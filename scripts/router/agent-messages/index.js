"use strict";

// Agent Message module (ADR 0009): checks Agent Message Grants, routes Agent
// Requests and Agent Replies between capable sessions through the Router, posts
// visible linked records in both conversations, and appends every state change
// to the private ledger before it takes effect.
const crypto = require("node:crypto");
const { DiscordError, withDeadline } = require("../discord-rest.js");
const { OpError } = require("../ops/errors.js");
const { parsePeerPair } = require("../registry.js");
const { createAgentMessageLedger } = require("./ledger.js");
const {
  formatConversationLabel,
  formatRecordChunks,
  formatRecordHeader,
  linkSuffixReserve,
  messageLink,
} = require("./record-format.js");
const { editWebhookRecord, postRecord, reactMark } = require("./records.js");
const { sha256Hex } = require("../peer-channel/envelope.js");
const {
  PEER_MARK_AMBIGUOUS_TARGET,
  PEER_MARK_DEPTH_EXCEEDED,
  PEER_MARK_FAILED,
  PEER_MARK_NOT_ACCEPTED,
  PEER_MARK_TAKEN,
  PEER_MARK_TARGET_CLOSED,
  PEER_MARK_TARGET_OFFLINE,
  PEER_MARK_TEXT_TOO_LONG,
  PEER_MARK_UNKNOWN_TARGET,
  createPeerChannel,
  normalizeEmoji,
  peerMarkForRefusalCode,
  refusalCodeForPeerMark,
} = require("../peer-channel/index.js");

const CAPABILITY = "agent_messages";
const DEFAULT_TIMEOUT_MINUTES = 30;
const MAX_TIMEOUT_MINUTES = 120;
const DEFAULT_MINUTE_MS = 60000;
const DEFAULT_PEER_EXPIRY_GUARD_MS = 5000;
const DEFAULT_PEER_EXPIRY_RETRY_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_PEER_SETTLE_DELAY_MS = 45000;
const DEFAULT_RATE_WINDOW_MS = 3600000;
const DEFAULT_RECOVERY_READY_WAIT_MS = 2000;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const LEDGER_RETENTION_MINUTES = 30 * 24 * 60;
const RECENT_REFUSALS = 20;
const DEFAULT_LIMITS = Object.freeze({
  depth: 3,
  requests_per_hour: 20,
  open_requests: 5,
  max_characters: 4000,
});
const MARK_REPLIED = "✅";
const MARK_FAILED = "⚠️";
const PUBLIC_THREAD = 11;
const FORUM_TYPES = new Set([15, 16]);
const ARCHIVED_THREAD_CODE = 50083;
const MAX_DISCORD_THREAD_NAME_LENGTH = 100;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const DISCORD_LINK = /^https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/[^/\s]+\/([^/\s]+)(?:\/[^/\s]+)?\/?$/;

const isNonEmptyString = value => typeof value === "string" && value.trim().length > 0;
const isValidPeerThreadSpec = value => isNonEmptyString(value)
  && value.length <= MAX_DISCORD_THREAD_NAME_LENGTH
  && !CONTROL_CHAR_RE.test(value);
const isId = value => typeof value === "string" && /^[\w-]+$/.test(value);
const isArchivedThreadError = error => error instanceof DiscordError && error.body?.code === ARCHIVED_THREAD_CODE;
const isSettledMarkError = error => error instanceof DiscordError && (error.status === 404 || error.body?.code === ARCHIVED_THREAD_CODE);
const mintId = prefix => `${prefix}-${crypto.randomBytes(6).toString("hex")}`;

function isProjectPublicThread(channel, projectRoute) {
  return Boolean(
    channel
    && channel.type === PUBLIC_THREAD
    && !FORUM_TYPES.has(channel.parent?.type)
    && String(channel.parentId) === projectRoute.channel_id,
  );
}

function isGrantedProject(senderRoute, targetProjectRoute) {
  return Boolean(
    senderRoute && !senderRoute.remote
    && targetProjectRoute && !targetProjectRoute.remote
    && senderRoute.agent_message_targets.has(targetProjectRoute.project),
  );
}

function minuteMs(env = process.env) {
  const raw = env.CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS;
  const value = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value > 0 ? value : DEFAULT_MINUTE_MS;
}

function retentionMs(env = process.env) {
  return LEDGER_RETENTION_MINUTES * minuteMs(env);
}

function expiryRetryDelayMs(env = process.env) {
  return Math.max(25, Math.min(5000, Math.round(minuteMs(env) / 4)));
}

function peerExpiryGuardMs(env = process.env) {
  const raw = env.CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS;
  const value = Number(raw);
  if (raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0) return value;
  return Math.min(DEFAULT_PEER_EXPIRY_GUARD_MS, Math.round(minuteMs(env) / 12));
}

function peerExpiryRetryWindowMs(env = process.env) {
  const raw = env.CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS;
  const value = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_PEER_EXPIRY_RETRY_WINDOW_MS;
}

function peerSettleDelayMs(env = process.env) {
  const raw = env.CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS;
  const value = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_PEER_SETTLE_DELAY_MS;
}

function recoveryReadyWaitMs(env = process.env) {
  const own = env.CCDM_ROUTER_AGENT_MESSAGE_READY_WAIT_MS;
  const ownValue = Number(own);
  if (own !== undefined && own !== "" && Number.isFinite(ownValue) && ownValue >= 0) return ownValue;
  const hello = env.CCDM_ROUTER_HELLO_READY_WAIT_MS;
  const helloValue = Number(hello);
  if (hello !== undefined && hello !== "" && Number.isFinite(helloValue) && helloValue >= 0) {
    return Math.min(helloValue, DEFAULT_RECOVERY_READY_WAIT_MS);
  }
  return DEFAULT_RECOVERY_READY_WAIT_MS;
}

function rateWindowMs(env = process.env) {
  const raw = env.CCDM_ROUTER_AGENT_MESSAGE_RATE_WINDOW_MS;
  const value = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value > 0 ? value : DEFAULT_RATE_WINDOW_MS;
}

function conversationOf(route, threadName = undefined) {
  return {
    project: route.project,
    provider: route.type,
    conversation_id: route.channel_id,
    ...(route.thread_id ? { thread_id: route.thread_id, thread_name: threadName ?? null } : {}),
  };
}

function statusConversation(conversation) {
  return {
    project: conversation.project,
    provider: conversation.provider ?? null,
    conversation_id: conversation.conversation_id ?? null,
    ...(conversation.machine ? { machine: conversation.machine } : {}),
    ...(conversation.thread_id
      ? { thread_id: conversation.thread_id, thread_name: conversation.thread_name ?? null }
      : (conversation.thread ? { thread: conversation.thread } : {})),
  };
}

function noticeTargetOf(conversation) {
  return {
    project: conversation.project,
    provider: conversation.provider ?? null,
    conversation_id: conversation.conversation_id ?? null,
    ...(conversation.machine ? { machine: conversation.machine } : {}),
    ...(conversation.thread_id
      ? { thread_id: conversation.thread_id, thread_name: conversation.thread_name ?? null }
      : (conversation.thread ? { thread: conversation.thread } : {})),
  };
}

function channelName(channel) {
  return typeof channel?.name === "string" && channel.name.length > 0 ? channel.name : null;
}

function sameConversation(a, b) {
  return Boolean(
    a && b
    && (a.machine ?? null) === (b.machine ?? null)
    && a.project === b.project
    && a.conversation_id === b.conversation_id,
  );
}

function isAddressedToCaller(exchange, from) {
  if (exchange.to.machine) return false;
  if (sameConversation(exchange.to, from)) return true;
  // A channel conversation whose project moved to another channel while open
  // still addresses that project's channel role; route validation closes it as `failed`.
  return !exchange.to.thread_id && !from.thread_id && exchange.to.project === from.project;
}

function checkOpenExchangeRoutes(table, exchange, from) {
  const targetRoute = table.projects.get(exchange.to.project);
  if (!targetRoute || targetRoute.remote) return `target project ${exchange.to.project} is no longer registered`;
  if (targetRoute.channel_id !== exchange.to_channel_id || !sameConversation(exchange.to, from)) {
    return `target project ${exchange.to.project} moved to another channel`;
  }
  if (exchange.from?.machine) return null;
  const senderRoute = table.projects.get(exchange.from.project);
  if (!senderRoute || senderRoute.remote) return `sender project ${exchange.from.project} is no longer registered`;
  if (senderRoute.channel_id !== exchange.from_channel_id) {
    return `sender project ${exchange.from.project} moved to another channel`;
  }
  return null;
}

function peerReplyResult(requestId, machine) {
  return {
    request_id: requestId,
    peer: true,
    machine,
    delivered_to_live_session: null,
    message: `Reply sent to peer machine ${machine}; the asker's session state is not known here.`,
  };
}

function isCapableListener(connection) {
  return Boolean(connection && connection.listener !== false && connection.capabilities?.has(CAPABILITY));
}

function normalizeContextPct(value) {
  if (value === undefined || value === null) return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num) : undefined;
}

function routeForConversation(table, conversation, expectedChannelId = null) {
  const projectRoute = table?.projects?.get(conversation.project);
  if (!projectRoute || projectRoute.remote) return null;
  if (expectedChannelId && projectRoute.channel_id !== expectedChannelId) return null;
  if (conversation.thread_id) {
    return {
      project: projectRoute.project,
      type: conversation.provider,
      channel_id: conversation.thread_id,
      parent_channel_id: projectRoute.channel_id,
      thread_id: conversation.thread_id,
      webhook_id: projectRoute.webhook_id,
    };
  }
  return { ...projectRoute, type: conversation.provider };
}

function errorSummary(error) {
  return {
    ...(error?.code ? { code: String(error.code) } : {}),
    ...(error?.status ? { status: error.status } : {}),
    message: error?.message ? String(error.message) : String(error),
  };
}

function createAgentMessages({
  stateDir,
  context,
  getTable,
  peerChannel = null,
  findListener,
  listThreadListeners = () => [],
  deliver,
  log,
}) {
  const ownsPeerChannel = !peerChannel;
  const activePeerChannel = peerChannel ?? createPeerChannel({ context, getTable, log });
  const ledger = createAgentMessageLedger({ stateDir });
  // request_id -> exchange state
  const exchanges = new Map();
  // delivery_id -> delivery record
  const deliveries = new Map();
  // Inbound Peer Channel deduplication: message IDs and `${fromMachine}:${requestId}` decisions.
  const seenPeerMessageIds = new Set();
  const seenPeerRequests = new Map();
  const seenPeerReplyMessageIds = new Set();
  const seenPeerReplies = new Set();
  // Peer Channel marks already placed by this Router: `${channelId}:${messageId}:${normalizedEmoji}`.
  const placedPeerMarks = new Set();
  // sending project -> timestamps (ms) of counted requests in the sliding window
  const rateTimestamps = new Map();
  // serialized [op, project, conversation_id, from_launch, idempotency_key] -> { at_ms, ok, result?, code?, message? }
  const idempotencyCache = new Map();
  // same key -> tail promise serializing concurrent identical calls
  const idempotencyLocks = new Map();
  // sending project -> tail promise serializing limit checks, ledger append, and counter updates
  const projectSendLocks = new Map();
  // latest 20 refusals for `router status`
  const recentRefusals = [];
  const pendingTimers = new Set();
  // Startup settle window for inbound peer requests discovered by startup catch-up.
  // part1MessageId -> { inbound, expiresAtMs, settleDeadlineMs, timer }
  const pendingSettleRequests = new Map();
  let gatewayIsReady = !context.gatewayReady;
  let startupSettleDeadlineMs = context.gatewayReady ? null : Date.now() + peerSettleDelayMs();
  if (context.gatewayReady) {
    context.gatewayReady.then(() => {
      gatewayIsReady = true;
      if (startupSettleDeadlineMs === null) {
        startupSettleDeadlineMs = Date.now() + peerSettleDelayMs();
      }
    });
  }
  let closed = false;

  function trackTimeout(fn, delayMs) {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      fn();
    }, delayMs);
    pendingTimers.add(timer);
    return timer;
  }

  function clearTrackedTimeout(timer) {
    if (!timer) return;
    pendingTimers.delete(timer);
    clearTimeout(timer);
  }

  async function waitForGatewayReady(maxWaitMs) {
    if (gatewayIsReady || !context.gatewayReady) return true;
    if (closed) return false;
    const waitMs = Math.max(0, maxWaitMs);
    if (waitMs === 0) return false;
    let timer = null;
    const timedOut = new Promise(resolve => {
      timer = trackTimeout(() => resolve(false), waitMs);
    });
    try {
      return await Promise.race([context.gatewayReady.then(() => true), timedOut]);
    } finally {
      clearTrackedTimeout(timer);
    }
  }

  function whenGatewayReady(fn) {
    if (!context.gatewayReady) return null;
    return context.gatewayReady.then(() => {
      if (closed) return;
      return fn();
    }).catch(error => log?.(`agent_message_gateway_retry_failed error=${error.message}`));
  }

  async function waitForPostReady(exchange, maxWaitMs) {
    if (!exchange.postReady) return;
    const waitMs = Math.max(0, maxWaitMs);
    let timer = null;
    const timedOut = new Promise(resolve => {
      timer = trackTimeout(resolve, waitMs);
    });
    try {
      await Promise.race([exchange.postReady, timedOut]);
    } finally {
      clearTrackedTimeout(timer);
    }
  }

  async function waitForReplyReady(exchange, maxWaitMs) {
    if (!exchange.replyReady) return;
    const waitMs = Math.max(0, maxWaitMs);
    let timer = null;
    const timedOut = new Promise(resolve => {
      timer = trackTimeout(resolve, waitMs);
    });
    try {
      await Promise.race([exchange.replyReady, timedOut]);
    } finally {
      clearTrackedTimeout(timer);
    }
  }

  function assertLedgerAvailable() {
    const error = ledger.error();
    if (error !== null) {
      throw new OpError("ledger_unavailable", `agent message ledger unavailable: ${error}`);
    }
  }

  function idempotencyKeyFromParts(op, project, conversationId, launch, key) {
    return JSON.stringify([op, project, conversationId, launch, key]);
  }

  function idempotencyKeyFor(op, session, key) {
    return idempotencyKeyFromParts(op, session.route.project, session.route.channel_id, session.keyFingerprint, key);
  }

  function pruneExpiredIdempotency(now) {
    for (const [key, entry] of idempotencyCache) {
      if (now - entry.at_ms < IDEMPOTENCY_TTL_MS) break;
      idempotencyCache.delete(key);
    }
  }

  function lookupIdempotency(cacheKey, now) {
    const entry = idempotencyCache.get(cacheKey);
    if (!entry) return null;
    if (now - entry.at_ms >= IDEMPOTENCY_TTL_MS) {
      idempotencyCache.delete(cacheKey);
      return null;
    }
    return entry;
  }

  function storeIdempotency(cacheKey, entry) {
    pruneExpiredIdempotency(entry.at_ms);
    idempotencyCache.delete(cacheKey);
    idempotencyCache.set(cacheKey, entry);
  }

  function replayIdempotency(entry) {
    if (entry.ok) return { ...entry.result };
    throw new OpError(entry.code, entry.message);
  }

  async function withIdempotency(cacheKey, fn) {
    const previous = idempotencyLocks.get(cacheKey) ?? Promise.resolve();
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    idempotencyLocks.set(cacheKey, lock);
    await previous;
    try {
      const cached = lookupIdempotency(cacheKey, Date.now());
      if (cached) return replayIdempotency(cached);
      try {
        const result = await fn();
        storeIdempotency(cacheKey, { at_ms: Date.now(), ok: true, result: { ...result } });
        return result;
      } catch (error) {
        if (error instanceof OpError && error.code !== "ledger_unavailable" && error.code !== "invalid_args") {
          storeIdempotency(cacheKey, { at_ms: Date.now(), ok: false, code: error.code, message: error.message });
        }
        throw error;
      }
    } finally {
      if (idempotencyLocks.get(cacheKey) === lock) idempotencyLocks.delete(cacheKey);
      release();
    }
  }

  async function withProjectSendLock(project, fn) {
    const previous = projectSendLocks.get(project) ?? Promise.resolve();
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    projectSendLocks.set(project, lock);
    await previous;
    try {
      return await fn();
    } finally {
      if (projectSendLocks.get(project) === lock) projectSendLocks.delete(project);
      release();
    }
  }

  function pruneRate(project, now) {
    const list = rateTimestamps.get(project);
    if (!list) return [];
    const cutoff = now - rateWindowMs();
    const kept = list.filter(ts => ts > cutoff);
    if (kept.length === 0) rateTimestamps.delete(project);
    else rateTimestamps.set(project, kept);
    return kept;
  }

  function recordRate(project, now) {
    const kept = pruneRate(project, now);
    kept.push(now);
    rateTimestamps.set(project, kept);
  }

  function usesDiscordClock(exchange) {
    return Boolean(exchange.from?.machine || (exchange.to?.machine && exchange.peer_expiry_fixed));
  }

  function exchangeNowMs(exchange) {
    return usesDiscordClock(exchange) ? activePeerChannel.discordNowMs() : Date.now();
  }

  function expiryTargetMs(exchange) {
    if (exchange.to?.machine && exchange.peer_expiry_fixed) {
      return exchange.expires_at_ms + peerExpiryGuardMs();
    }
    if (exchange.from?.machine) {
      return exchange.expires_at_ms + 1;
    }
    return exchange.expires_at_ms;
  }

  function isOpenUnexpired(exchange, now) {
    const current = usesDiscordClock(exchange) ? activePeerChannel.discordNowMs() : now;
    return exchange.state === "open" && exchange.expires_at_ms > current;
  }

  function countOpenRequests(conversation, now) {
    let count = 0;
    for (const exchange of exchanges.values()) {
      if (isOpenUnexpired(exchange, now) && sameConversation(exchange.from, conversation)) count += 1;
    }
    return count;
  }

  function nextDepth(conversation, now) {
    let deepest = 0;
    for (const exchange of exchanges.values()) {
      if (isOpenUnexpired(exchange, now) && sameConversation(exchange.to, conversation) && exchange.depth > deepest) {
        deepest = exchange.depth;
      }
    }
    return deepest + 1;
  }

  async function withExchangeLock(exchange, fn) {
    const previous = exchange.lock ?? Promise.resolve();
    let release;
    exchange.lock = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  function clearExpiry(exchange) {
    if (exchange.timer) {
      clearTimeout(exchange.timer);
      exchange.timer = null;
    }
    exchange.expiry_retrying = false;
  }

  function clearFailRetry(exchange) {
    if (exchange.fail_timer) {
      clearTimeout(exchange.fail_timer);
      exchange.fail_timer = null;
    }
  }

  async function fetchChannel(channelId) {
    try {
      return await context.discord?.client?.channels.fetch(channelId) ?? null;
    } catch {
      return null;
    }
  }

  async function isThreadArchived(conversation) {
    if (!conversation?.thread_id) return false;
    const channel = await fetchChannel(conversation.thread_id);
    return Boolean(channel?.archived);
  }

  async function resolveConversation(route) {
    if (!route.thread_id) return conversationOf(route);
    const channel = await fetchChannel(route.thread_id);
    return conversationOf(route, channelName(channel));
  }

  async function resolveTarget(ctx, senderRoute, rawTarget) {
    const deny = () => ({
      ok: false,
      code: "not_granted",
      message: `${senderRoute?.project ?? ctx.session.route.project} is not granted to send Agent Requests to ${rawTarget}`,
      to: null,
    });
    const unknown = () => ({
      ok: false,
      code: "unknown_target",
      message: `unknown target: ${rawTarget}`,
      to: null,
    });

    const linkMatch = DISCORD_LINK.exec(rawTarget);
    if (linkMatch) {
      const linkedId = linkMatch[1];
      let projectRoute = ctx.table.channels.get(linkedId) ?? null;
      let channel = null;
      if (!projectRoute) {
        channel = await fetchChannel(linkedId);
        projectRoute = channel?.parentId ? (ctx.table.channels.get(String(channel.parentId)) ?? null) : null;
      }
      if (!isGrantedProject(senderRoute, projectRoute)) return deny();
      if (!isProjectPublicThread(channel, projectRoute)) return unknown();
      const listener = findListener({ project: projectRoute.project, conversation_id: linkedId, thread_id: linkedId });
      const to = {
        project: projectRoute.project,
        provider: listener?.route.type ?? projectRoute.type,
        conversation_id: linkedId,
        thread_id: linkedId,
        thread_name: channelName(channel),
      };
      return { ok: true, to, targetListener: listener, archived: Boolean(channel.archived) };
    }

    const slash = rawTarget.indexOf("/");
    const targetHead = slash >= 0 ? rawTarget.slice(0, slash) : rawTarget;
    const targetThreadSpec = slash >= 0 ? rawTarget.slice(slash + 1) : null;

    if (targetHead.includes(":")) {
      if (!senderRoute || senderRoute.remote) return deny();
      const pair = parsePeerPair(targetHead);
      if (!pair) return deny();
      const ownBotId = ctx.bot?.id ?? ctx.discord?.client?.user?.id ?? null;
      if (!ctx.table.machineLabel || !ctx.table.peerChannelId) return deny();
      if (pair.label === ctx.table.machineLabel) return deny();
      const peer = ctx.table.peers?.get(pair.label);
      if (!peer || (ownBotId && peer.bot_user_id === ownBotId)) return deny();
      const canonical = `${pair.label}:${pair.project}`;
      if (!senderRoute.agent_message_targets.has(canonical)) return deny();
      if (slash >= 0 && !isValidPeerThreadSpec(targetThreadSpec)) return unknown();
      const to = {
        project: pair.project,
        provider: null,
        conversation_id: null,
        machine: pair.label,
        ...(targetThreadSpec ? { thread: targetThreadSpec } : {}),
      };
      return { ok: true, peer: true, to, targetThread: targetThreadSpec, targetListener: null, archived: false };
    }

    if (slash >= 0) {
      const projectName = targetHead;
      const threadSpec = targetThreadSpec;
      const projectRoute = projectName === "root" ? null : (ctx.table.projects.get(projectName) ?? null);
      if (!isGrantedProject(senderRoute, projectRoute)) return deny();
      if (!threadSpec) return unknown();
      if (isId(threadSpec)) {
        const byId = await fetchChannel(threadSpec);
        if (isProjectPublicThread(byId, projectRoute)) {
          const listener = findListener({ project: projectRoute.project, conversation_id: threadSpec, thread_id: threadSpec });
          const to = {
            project: projectRoute.project,
            provider: listener?.route.type ?? projectRoute.type,
            conversation_id: threadSpec,
            thread_id: threadSpec,
            thread_name: channelName(byId),
          };
          return { ok: true, to, targetListener: listener, archived: Boolean(byId.archived) };
        }
      }
      const matches = [];
      for (const connection of listThreadListeners(projectRoute.project)) {
        const channel = await fetchChannel(connection.route.thread_id);
        if (channel && channelName(channel) === threadSpec) matches.push({ connection, channel });
      }
      if (matches.length === 0) return unknown();
      if (matches.length > 1) {
        return {
          ok: false,
          code: "ambiguous_target",
          message: `ambiguous target: multiple live threads in ${projectRoute.project} are named ${threadSpec}`,
          to: null,
        };
      }
      const [{ connection, channel }] = matches;
      const threadId = connection.route.thread_id;
      const to = {
        project: projectRoute.project,
        provider: connection.route.type,
        conversation_id: threadId,
        thread_id: threadId,
        thread_name: channelName(channel),
      };
      return { ok: true, to, targetListener: connection, archived: Boolean(channel.archived) };
    }

    const targetRoute = rawTarget === "root" ? null : (ctx.table.projects.get(rawTarget) ?? null);
    if (!isGrantedProject(senderRoute, targetRoute)) return deny();
    const to = conversationOf(targetRoute);
    return { ok: true, to, targetListener: findListener(to), archived: false };
  }

  async function appendBestEffort(fields) {
    try {
      return await ledger.append(fields);
    } catch (error) {
      log?.(`agent_message_ledger_failed type=${fields.type} error=${error.message}`);
      return null;
    }
  }

  function pushRecentRefusal(record) {
    recentRefusals.push({
      at: record.at,
      from: statusConversation(record.from),
      target: record.target ?? record.request_id ?? null,
      code: record.code,
    });
    if (recentRefusals.length > RECENT_REFUSALS) recentRefusals.shift();
  }

  async function recordRefusal({
    op, from, to, target, requestId, code, message, fromLaunch = null, idempotencyKey,
    peerChannelId = null, peerMessageId = null,
  }) {
    const record = await ledger.append({
      type: "refusal",
      refusal_id: mintId("ref"),
      op,
      from,
      to: to ?? null,
      ...(target !== undefined ? { target } : {}),
      ...(requestId !== undefined ? { request_id: requestId } : {}),
      code,
      message,
      ...(fromLaunch ? { from_launch: fromLaunch } : {}),
      idempotency_key: idempotencyKey,
      ...(peerChannelId ? { peer_channel_id: peerChannelId } : {}),
      ...(peerMessageId ? { peer_message_id: peerMessageId } : {}),
    });
    pushRecentRefusal(record);
    return record;
  }

  async function markPost(channelId, messageId, emoji, requestId) {
    try {
      await reactMark(context, { channelId, messageId, emoji });
      return true;
    } catch (error) {
      if (isSettledMarkError(error)) return true;
      log?.(`agent_message_mark_failed id=${requestId} channel=${channelId} message=${messageId} emoji=${emoji} error=${error.message}`);
      return false;
    }
  }

  async function markExchangePost(exchange, side, postRef, emoji, { kind = "request" } = {}) {
    const key = kind === "reply" ? `reply:${side}:${emoji}` : `${side}:${emoji}`;
    if (exchange.marks.has(key)) return;
    const settled = await markPost(postRef.channel_id, postRef.message_id, emoji, exchange.request_id);
    if (!settled) return;
    exchange.marks.add(key);
    await appendBestEffort({
      type: "mark",
      request_id: exchange.request_id,
      ...(kind === "reply" ? { kind } : {}),
      side,
      emoji,
    });
  }

  async function enqueueDelivery({ deliveryId = mintId("del"), kind, requestId, to, toLaunch, payload }) {
    if (deliveries.has(deliveryId)) return;
    await appendBestEffort({
      type: "delivery",
      delivery_id: deliveryId,
      kind,
      request_id: requestId,
      to,
      to_launch: toLaunch,
      ...payload,
    });
    if (closed || deliveries.has(deliveryId)) return;
    const event = {
      event: "agent_message",
      delivery_id: deliveryId,
      kind,
      request_id: requestId,
      ...payload,
    };
    deliveries.set(deliveryId, {
      delivery_id: deliveryId,
      kind,
      request_id: requestId,
      to,
      to_launch: toLaunch,
      event,
      acked: false,
    });
    const listener = findListener(to);
    if (isCapableListener(listener) && listener.keyFingerprint === toLaunch) {
      deliver(listener, event);
    }
  }

  function clearPendingSettle(part1MessageId) {
    const entry = pendingSettleRequests.get(part1MessageId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    pendingSettleRequests.delete(part1MessageId);
  }

  function schedulePendingSettle(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (closed) return;
    const settleRemainingMs = entry.settleDeadlineMs - Date.now();
    const expiryRemainingMs = entry.expiresAtMs - activePeerChannel.discordNowMs() + 1;
    const delayMs = Math.max(0, Math.min(settleRemainingMs, expiryRemainingMs));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const key = entry.inbound.part1MessageId;
      if (closed || !pendingSettleRequests.has(key)) return;
      pendingSettleRequests.delete(key);
      activePeerChannel.enqueueInbound?.(() => handleInboundPeerRequest({
        ...entry.inbound,
        fromStartupCatchUp: false,
        settleDeadlineMs: null,
      }));
    }, delayMs);
  }

  function deferInboundPeerRequestForSettle(inbound, expiresAtMs, settleDeadlineMs) {
    const key = inbound.part1MessageId;
    if (pendingSettleRequests.has(key)) return;
    const entry = { inbound, expiresAtMs, settleDeadlineMs, timer: null };
    pendingSettleRequests.set(key, entry);
    schedulePendingSettle(entry);
  }

  function reschedulePendingSettleRequests() {
    if (closed) return;
    for (const entry of pendingSettleRequests.values()) {
      schedulePendingSettle(entry);
    }
  }

  function wakePendingSettleForListener(connection) {
    if (closed || pendingSettleRequests.size === 0) return;
    const isThread = Boolean(connection.route.thread_id);
    for (const [part1MessageId, entry] of [...pendingSettleRequests.entries()]) {
      const target = entry.inbound.target;
      if (!target || target.project !== connection.route.project) continue;
      if (Boolean(target.thread) !== isThread) continue;
      clearPendingSettle(part1MessageId);
      const stillWithinSettle = Date.now() < entry.settleDeadlineMs;
      activePeerChannel.enqueueInbound?.(() => handleInboundPeerRequest({
        ...entry.inbound,
        fromStartupCatchUp: stillWithinSettle,
        settleDeadlineMs: stillWithinSettle ? entry.settleDeadlineMs : null,
      }));
    }
  }

  function onListenerHello(connection) {
    if (!isCapableListener(connection)) return;
    const acting = conversationOf(connection.route);
    for (const delivery of deliveries.values()) {
      if (delivery.acked) continue;
      if (delivery.to_launch !== connection.keyFingerprint) continue;
      if (!sameConversation(delivery.to, acting)) continue;
      deliver(connection, delivery.event);
    }
    wakePendingSettleForListener(connection);
  }

  async function sendNotice(exchange, { deliveryId, outcome, code = null, text }) {
    const ts = new Date().toISOString();
    const target = noticeTargetOf(exchange.to);
    const post = exchange.sender_post
      ? { channel_id: exchange.sender_post.channel_id, message_id: exchange.sender_post.message_id }
      : null;
    await enqueueDelivery({
      ...(deliveryId ? { deliveryId } : {}),
      kind: "notice",
      requestId: exchange.request_id,
      to: exchange.from,
      toLaunch: exchange.from_launch,
      payload: { target, outcome, ...(code ? { code } : {}), text, ts, post },
    });
  }

  function peerPart1MessageIds(exchange) {
    const ids = [];
    if (exchange.peer_message_id) ids.push(exchange.peer_message_id);
    if (exchange.peer_extra_part1_ids) {
      for (const id of exchange.peer_extra_part1_ids) {
        if (id && id !== exchange.peer_message_id) ids.push(id);
      }
    }
    return ids;
  }

  function needsPeerFailedMark(exchange) {
    if (!exchange.from?.machine || exchange.state !== "failed" || !exchange.peer_channel_id) return false;
    const failedNorm = normalizeEmoji(PEER_MARK_FAILED);
    for (const messageId of peerPart1MessageIds(exchange)) {
      if (!placedPeerMarks.has(`${exchange.peer_channel_id}:${messageId}:${failedNorm}`)) {
        return true;
      }
    }
    return false;
  }

  function needsMarks(exchange, emoji) {
    return Boolean(
      (exchange.sender_post && !exchange.marks.has(`sender:${emoji}`))
      || (exchange.receiver_post && !exchange.marks.has(`receiver:${emoji}`))
      || (exchange.from?.machine && emoji === MARK_FAILED && exchange.reply_sender_post && !exchange.marks.has(`reply:sender:${emoji}`))
      || (emoji === MARK_FAILED && needsPeerFailedMark(exchange)),
    );
  }

  async function markRequestSide(exchange, side, emoji) {
    if (closed) return;
    const postRef = side === "sender" ? exchange.sender_post : exchange.receiver_post;
    if (postRef) {
      await markExchangePost(exchange, side, postRef, emoji);
    }
  }

  async function markReplySide(exchange, side, emoji) {
    if (closed) return;
    const postRef = side === "sender" ? exchange.reply_sender_post : exchange.reply_receiver_post;
    if (postRef) {
      await markExchangePost(exchange, side, postRef, emoji, { kind: "reply" });
    }
  }

  async function markExpiredPosts(exchange) {
    if (closed) return;
    await markRequestSide(exchange, "sender", MARK_FAILED);
    await markRequestSide(exchange, "receiver", MARK_FAILED);
    if (exchange.from?.machine && exchange.reply_sender_post) {
      await markReplySide(exchange, "sender", MARK_FAILED);
    }
  }

  async function markRepliedPosts(exchange) {
    if (closed) return;
    await markRequestSide(exchange, "sender", MARK_REPLIED);
    await markRequestSide(exchange, "receiver", MARK_REPLIED);
  }

  async function notifyFailed(exchange, reason, { code = exchange.fail_code ?? null } = {}) {
    if (closed) return;
    await markExpiredPosts(exchange);
    if (closed) return;
    if (exchange.from?.machine) {
      if (exchange.peer_channel_id) {
        let allSettled = true;
        for (const messageId of peerPart1MessageIds(exchange)) {
          const settled = await markPeerPart1({
            channelId: exchange.peer_channel_id,
            messageId,
            emoji: PEER_MARK_FAILED,
            requestId: exchange.request_id,
            code: "request_failed",
          });
          if (!settled) allSettled = false;
        }
        if (allSettled) exchange.marks.add(`peer:${PEER_MARK_FAILED}`);
      }
      return;
    }
    await sendNotice(exchange, {
      deliveryId: exchange.fail_delivery_id,
      outcome: "failed",
      ...(code ? { code } : {}),
      text: `Agent Request ${exchange.request_id} to ${formatConversationLabel(exchange.to)} failed: ${reason}`,
    });
  }

  async function transitionToFailed(exchange, reason, { bestEffort = false, code = null } = {}) {
    const isInboundPeer = Boolean(exchange.from?.machine);
    const failDeliveryId = isInboundPeer ? null : mintId("del");
    const fields = {
      type: "failed",
      request_id: exchange.request_id,
      reason,
      ...(code ? { code } : {}),
      ...(failDeliveryId ? { delivery_id: failDeliveryId } : {}),
    };
    let record;
    if (bestEffort) {
      record = await appendBestEffort(fields);
      if (!record) return false;
    } else {
      record = await ledger.append(fields);
    }
    clearExpiry(exchange);
    clearFailRetry(exchange);
    exchange.state = "failed";
    exchange.pending_fail_reason = null;
    exchange.fail_reason = reason;
    exchange.fail_code = code ?? null;
    if (code && exchange.to?.machine) exchange.peer_state = code;
    exchange.fail_delivery_id = failDeliveryId;
    exchange.fail_at_ms = Date.parse(record.at);
    return true;
  }

  function scheduleFailRetry(exchange, reason) {
    clearFailRetry(exchange);
    if (closed || exchange.state !== "open") return;
    exchange.pending_fail_reason = reason;
    clearExpiry(exchange);
    exchange.fail_timer = setTimeout(() => {
      exchange.fail_timer = null;
      failRequest(exchange, reason)
        .catch(error => log?.(`agent_message_fail_retry_failed id=${exchange.request_id} error=${error.message}`));
    }, expiryRetryDelayMs());
  }

  async function failRequest(exchange, reason) {
    if (closed) return;
    const failed = await withExchangeLock(exchange, async () => {
      if (closed || exchange.state !== "open") return false;
      const ok = await transitionToFailed(exchange, reason, { bestEffort: true });
      if (!ok && !closed && exchange.state === "open" && ledger.error() === null) {
        scheduleFailRetry(exchange, reason);
      }
      return ok;
    });
    if (!failed) return;
    await withDeadline(null, () => notifyFailed(exchange, reason));
  }

  async function notifyExpired(exchange, { deliverNotice = true } = {}) {
    if (closed) return;
    await markExpiredPosts(exchange);
    if (closed || !deliverNotice || exchange.from?.machine) return;
    await sendNotice(exchange, {
      deliveryId: exchange.expired_delivery_id,
      outcome: "expired",
      text: `Agent Request ${exchange.request_id} to ${formatConversationLabel(exchange.to)} expired`,
    });
  }

  async function transitionToExpired(exchange, { bestEffort = false, reason = null } = {}) {
    clearExpiry(exchange);
    const isInboundPeer = Boolean(exchange.from?.machine);
    const expiredDeliveryId = isInboundPeer ? null : mintId("del");
    const fields = {
      type: "expired",
      request_id: exchange.request_id,
      ...(reason ? { reason } : {}),
      ...(expiredDeliveryId ? { delivery_id: expiredDeliveryId } : {}),
    };
    let record;
    if (bestEffort) {
      record = await appendBestEffort(fields);
      if (!record) {
        if (!closed && exchange.state === "open" && !exchange.pending_fail_reason && ledger.error() === null) {
          scheduleExpiry(exchange, expiryRetryDelayMs(), { retry: true });
        }
        return false;
      }
    } else {
      try {
        record = await ledger.append(fields);
      } catch (error) {
        if (!closed && exchange.state === "open" && !exchange.pending_fail_reason && ledger.error() === null) {
          scheduleExpiry(exchange, expiryRetryDelayMs(), { retry: true });
        }
        throw error;
      }
    }
    clearFailRetry(exchange);
    exchange.state = "expired";
    exchange.expired_reason = reason ?? null;
    exchange.expired_delivery_id = expiredDeliveryId;
    exchange.expired_at_ms = Date.parse(record.at);
    log?.(reason
      ? `agent_request_expired id=${exchange.request_id} reason=${reason}`
      : `agent_request_expired id=${exchange.request_id}`);
    return true;
  }

  async function expireRequest(exchange) {
    if (closed || exchange.expiring) return;
    exchange.expiring = true;
    exchange.expiry_retrying = false;
    try {
      await waitForPostReady(exchange, recoveryReadyWaitMs());
      if (closed || exchange.state !== "open" || exchange.pending_fail_reason) return;
      let expiryReason = null;
      if (exchange.to?.machine && exchange.peer_post_parts[0]?.message_id) {
        const table = getTable?.() ?? null;
        const peer = table?.peers?.get(exchange.to.machine) ?? null;
        if (exchange.peer_channel_id && peer?.bot_user_id) {
          let readResult = { ok: false, conclusive: false, failureDetail: "pre-expiry Peer Channel read failed" };
          try {
            readResult = await withDeadline(null, () => activePeerChannel.readExchangeBeforeExpiry({
              channelId: exchange.peer_channel_id,
              part1MessageId: exchange.peer_post_parts[0].message_id,
              requestId: exchange.request_id,
              peerLabel: exchange.to.machine,
              peerBotId: peer.bot_user_id,
              shouldCheckMarks: () => !closed && exchange.state === "open" && !exchange.pending_fail_reason,
            }));
          } catch (error) {
            log?.(`peer_pre_expiry_read_failed id=${exchange.request_id} error=${error.message}`);
            readResult = { ok: false, conclusive: false, failureDetail: error.message };
          }
          if (closed || exchange.state !== "open" || exchange.pending_fail_reason) return;
          if (!readResult?.ok) {
            const retryDeadlineMs = Math.max(
              exchange.expires_at_ms + 1,
              exchange.expires_at_ms + peerExpiryRetryWindowMs(),
            );
            const nowMs = exchangeNowMs(exchange);
            if (nowMs < retryDeadlineMs) {
              const delayMs = Math.min(expiryRetryDelayMs(), (retryDeadlineMs - nowMs) + 1);
              scheduleExpiry(exchange, delayMs, { retry: true });
              return;
            }
            const detail = readResult?.failureDetail || "Peer Channel read failed";
            expiryReason = `Peer Channel pre-expiry read retry window elapsed (${detail})`;
          } else if (readResult?.reason) {
            expiryReason = readResult.reason;
          }
        }
        if (closed || exchange.state !== "open" || exchange.pending_fail_reason) return;
      }
      if (usesDiscordClock(exchange) && activePeerChannel.discordNowMs() <= exchange.expires_at_ms) {
        scheduleExpiry(exchange);
        return;
      }
      const expired = await withExchangeLock(exchange, async () => {
        if (closed || exchange.state !== "open" || exchange.pending_fail_reason) return false;
        return transitionToExpired(exchange, { bestEffort: true, reason: expiryReason });
      });
      if (!expired) return;
      await withDeadline(null, () => notifyExpired(exchange));
    } finally {
      exchange.expiring = false;
    }
  }

  function scheduleExpiry(exchange, delayMs = null, { retry = false } = {}) {
    clearExpiry(exchange);
    if (closed || exchange.state !== "open") return;
    exchange.expiry_retrying = Boolean(retry);
    const delay = delayMs === null
      ? Math.max(0, expiryTargetMs(exchange) - exchangeNowMs(exchange))
      : Math.max(0, delayMs);
    exchange.timer = setTimeout(() => {
      exchange.timer = null;
      exchange.expiry_retrying = false;
      expireRequest(exchange).catch(error => log?.(`agent_message_expire_failed id=${exchange.request_id} error=${error.message}`));
    }, delay);
  }

  function rescheduleDiscordClockExchanges() {
    if (closed) return;
    for (const exchange of exchanges.values()) {
      if (exchange.state !== "open" || !usesDiscordClock(exchange) || !exchange.timer || exchange.expiry_retrying) continue;
      scheduleExpiry(exchange);
    }
    reschedulePendingSettleRequests();
  }

  function rescheduleAllDiscordClockExchanges() {
    if (closed) return;
    for (const exchange of exchanges.values()) {
      if (exchange.state !== "open" || !usesDiscordClock(exchange)) continue;
      if (exchange.expiry_retrying && exchange.timer) continue;
      if (expiryTargetMs(exchange) <= exchangeNowMs(exchange)) {
        clearExpiry(exchange);
        expireRequest(exchange).catch(error => log?.(`agent_message_expire_failed id=${exchange.request_id} error=${error.message}`));
      } else {
        scheduleExpiry(exchange);
      }
    }
    reschedulePendingSettleRequests();
  }

  function getOpenOutboundPeerRequests(peerChannelId) {
    const table = getTable?.() ?? null;
    const ownBotId = context.bot?.id ?? context.discord?.client?.user?.id ?? null;
    const list = [];
    for (const exchange of exchanges.values()) {
      if (exchange.state !== "open" || exchange.pending_fail_reason) continue;
      if (!exchange.to?.machine || exchange.peer_channel_id !== peerChannelId) continue;
      const part1 = exchange.peer_post_parts[0];
      if (!part1?.message_id) continue;
      const peer = table?.peers?.get(exchange.to.machine) ?? null;
      const peerBotId = peer?.bot_user_id && peer.bot_user_id !== ownBotId ? peer.bot_user_id : null;
      let part1TimestampMs = part1.timestamp ? Date.parse(part1.timestamp) : NaN;
      if (!Number.isFinite(part1TimestampMs) && exchange.peer_expiry_fixed && Number.isFinite(exchange.expires_at_ms)) {
        const capped = Math.min(exchange.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES, MAX_TIMEOUT_MINUTES);
        part1TimestampMs = exchange.expires_at_ms - capped * minuteMs();
      }
      list.push({
        requestId: exchange.request_id,
        peerChannelId: exchange.peer_channel_id,
        peerLabel: exchange.to.machine,
        peerBotId,
        part1MessageId: part1.message_id,
        part1TimestampMs,
        isStillOpen: () => !closed && exchange.state === "open" && !exchange.pending_fail_reason,
      });
    }
    return list;
  }

  function postSlot(exchange, kind, side) {
    if (kind === "request") {
      if (side === "sender") {
        return {
          getPost: () => exchange.sender_post,
          setPost: ref => { exchange.sender_post = ref; },
          setFirst: ref => { if (!exchange.sender_post) exchange.sender_post = ref; },
          getChunks: () => exchange.sender_post_chunks,
          setChunks: chunks => { exchange.sender_post_chunks = chunks; },
          isDone: () => exchange.sender_post_done,
          setDone: value => { exchange.sender_post_done = value; },
          getLinkedUrl: () => exchange.sender_post_linked_url ?? null,
          setLinkedUrl: url => { exchange.sender_post_linked_url = url; },
        };
      }
      if (side === "receiver") {
        return {
          getPost: () => exchange.receiver_post,
          setPost: ref => { exchange.receiver_post = ref; },
          setFirst: ref => { if (!exchange.receiver_post) exchange.receiver_post = ref; },
          getChunks: () => exchange.receiver_post_chunks,
          setChunks: chunks => { exchange.receiver_post_chunks = chunks; },
          isDone: () => exchange.receiver_post_done,
          setDone: value => { exchange.receiver_post_done = value; },
        };
      }
    } else if (kind === "reply") {
      if (side === "sender") {
        return {
          getPost: () => exchange.reply_sender_post,
          setPost: ref => { exchange.reply_sender_post = ref; },
          setFirst: ref => { if (!exchange.reply_sender_post) exchange.reply_sender_post = ref; },
          getChunks: () => exchange.reply_sender_post_chunks,
          setChunks: chunks => { exchange.reply_sender_post_chunks = chunks; },
          isDone: () => exchange.reply_sender_post_done,
          setDone: value => { exchange.reply_sender_post_done = value; },
          getLinkedUrl: () => exchange.reply_sender_post_linked_url ?? null,
          setLinkedUrl: url => { exchange.reply_sender_post_linked_url = url; },
        };
      }
      if (side === "receiver") {
        return {
          getPost: () => exchange.reply_receiver_post,
          setPost: ref => { exchange.reply_receiver_post = ref; },
          setFirst: ref => { if (!exchange.reply_receiver_post) exchange.reply_receiver_post = ref; },
          getChunks: () => exchange.reply_receiver_post_chunks,
          setChunks: chunks => { exchange.reply_receiver_post_chunks = chunks; },
          isDone: () => exchange.reply_receiver_post_done,
          setDone: value => { exchange.reply_receiver_post_done = value; },
        };
      }
    }
    return null;
  }

  async function recordPostChunk(exchange, { kind, side, channelId, chunkIndex, chunkCount, messageId }) {
    const slot = postSlot(exchange, kind, side);
    if (slot) {
      slot.getChunks()[chunkIndex] = messageId;
      if (chunkIndex === 0) slot.setFirst({ channel_id: channelId, message_id: messageId });
    }
    if (chunkCount > 1) {
      await appendBestEffort({
        type: "post_chunk",
        request_id: exchange.request_id,
        kind,
        side,
        channel_id: channelId,
        chunk_index: chunkIndex,
        chunk_count: chunkCount,
        message_id: messageId,
      });
    }
  }

  async function postExchangeRecord(exchange, {
    kind,
    side,
    conversation,
    route = null,
    header,
    text,
    contextPct,
    reserveHeaderChars = 0,
    recordMissingRoute = false,
    markDoneOnFailure = false,
    keepPartialPostOnFailure = false,
  }) {
    const slot = postSlot(exchange, kind, side);
    const isWebhook = side === "sender";
    if (slot.isDone()) {
      const existing = slot.getPost();
      if (!existing) return { ok: true, post: null };
      if (isWebhook) {
        return {
          ok: true,
          post: {
            ...existing,
            secret: null,
            firstChunk: formatRecordChunks(header, text, { reserveHeaderChars })[0],
          },
        };
      }
      return { ok: true, post: { ...existing } };
    }

    if (isWebhook && !route) {
      const reason = `sender project ${conversation.project} is no longer available`;
      if (markDoneOnFailure) slot.setDone(true);
      if (recordMissingRoute) {
        await appendBestEffort({
          type: "post",
          request_id: exchange.request_id,
          kind,
          side,
          channel_id: conversation.conversation_id,
          error: { message: reason },
        });
      }
      return { ok: false, post: null, reason };
    }

    if (await isThreadArchived(conversation)) {
      if (markDoneOnFailure) slot.setDone(true);
      await appendBestEffort({
        type: "post",
        request_id: exchange.request_id,
        kind,
        side,
        channel_id: conversation.conversation_id,
        skipped: "thread_archived",
      });
      return { ok: false, post: null, reason: `${side} thread is archived` };
    }

    try {
      const posted = await postRecord(context, {
        mode: isWebhook ? "webhook" : "bot",
        route,
        channelId: conversation.conversation_id,
        header,
        text,
        contextPct,
        reserveHeaderChars,
        existingMessageIds: slot.getChunks(),
        onChunkPosted: ({ chunkIndex, chunkCount, messageId }) => recordPostChunk(exchange, {
          kind,
          side,
          channelId: conversation.conversation_id,
          chunkIndex,
          chunkCount,
          messageId,
        }),
      });
      slot.setPost({ channel_id: posted.channel_id, message_id: posted.message_id });
      slot.setChunks([...posted.message_ids]);
      slot.setDone(true);
      await appendBestEffort({
        type: "post",
        request_id: exchange.request_id,
        kind,
        side,
        channel_id: posted.channel_id,
        message_id: posted.message_id,
        message_ids: posted.message_ids,
      });
      return { ok: true, post: posted };
    } catch (error) {
      if (keepPartialPostOnFailure && error.firstMessageId) {
        slot.setPost({ channel_id: conversation.conversation_id, message_id: error.firstMessageId });
      }
      if (markDoneOnFailure) slot.setDone(true);
      await appendBestEffort({
        type: "post",
        request_id: exchange.request_id,
        kind,
        side,
        channel_id: conversation.conversation_id,
        ...(error.firstMessageId ? { message_id: error.firstMessageId } : {}),
        ...(isArchivedThreadError(error) ? { skipped: "thread_archived" } : { error: errorSummary(error) }),
      });
      log?.(`agent_message_post_failed id=${exchange.request_id} kind=${kind} side=${side} error=${error.message}`);
      return { ok: false, post: null, reason: `${side} record post failed: ${error.message}` };
    }
  }

  async function linkWebhookRecord(exchange, { kind, conversation, route, post, targetLabel, counterpartUrl }) {
    if (!post || !counterpartUrl || !route || (await isThreadArchived(conversation))) return;
    const slot = postSlot(exchange, kind, "sender");
    if (slot?.getLinkedUrl?.() === counterpartUrl) return;
    const updatedHeader = formatRecordHeader({
      kind,
      direction: "to",
      label: targetLabel,
      requestId: exchange.request_id,
      counterpartUrl,
    });
    try {
      await editWebhookRecord({
        context,
        route,
        secret: post.secret,
        messageId: post.message_id,
        firstChunk: post.firstChunk,
        updatedHeader,
      });
      slot?.setLinkedUrl?.(counterpartUrl);
      await appendBestEffort({
        type: "post",
        request_id: exchange.request_id,
        kind,
        side: "sender",
        channel_id: post.channel_id,
        message_id: post.message_id,
        linked_url: counterpartUrl,
      });
    } catch (error) {
      log?.(`agent_message_link_edit_failed id=${exchange.request_id} kind=${kind} error=${error.message}`);
    }
  }

  async function postRequestSenderSide(exchange, { guildId, senderRoute, contextPct, linkChannelId }) {
    const header = formatRecordHeader({
      kind: "request",
      direction: "to",
      label: formatConversationLabel(exchange.to),
      requestId: exchange.request_id,
    });
    const result = await postExchangeRecord(exchange, {
      kind: "request",
      side: "sender",
      conversation: exchange.from,
      route: senderRoute,
      header,
      text: exchange.text,
      contextPct,
      reserveHeaderChars: linkSuffixReserve(guildId, linkChannelId),
      keepPartialPostOnFailure: true,
    });
    if (!result.ok) {
      await failRequest(exchange, result.reason);
      return { ok: false, post: null, url: null };
    }
    return {
      ok: true,
      post: result.post,
      url: messageLink(guildId, result.post.channel_id, result.post.message_id),
    };
  }

  async function linkRequestSenderSide(exchange, { senderRoute, senderPost, counterpartUrl }) {
    await linkWebhookRecord(exchange, {
      kind: "request",
      conversation: exchange.from,
      route: senderRoute,
      post: senderPost,
      targetLabel: formatConversationLabel(exchange.to),
      counterpartUrl,
    });
  }

  async function postRequestReceiverSide(exchange, { guildId, senderUrl }) {
    const header = formatRecordHeader({
      kind: "request",
      direction: "from",
      label: formatConversationLabel(exchange.from),
      requestId: exchange.request_id,
      counterpartUrl: senderUrl,
    });
    const result = await postExchangeRecord(exchange, {
      kind: "request",
      side: "receiver",
      conversation: exchange.to,
      header,
      text: exchange.text,
      keepPartialPostOnFailure: true,
    });
    if (!result.ok) {
      await failRequest(exchange, result.reason);
      return { ok: false, post: null, counterpartUrl: null };
    }
    return {
      ok: true,
      post: result.post,
      counterpartUrl: messageLink(guildId, result.post.channel_id, result.post.message_id),
    };
  }

  async function deliverRequestReceiverSide(exchange, { post }) {
    if (closed || exchange.state !== "open" || exchangeNowMs(exchange) >= exchange.expires_at_ms) return;
    const deliveredExpiresAt = exchange.from?.machine
      ? activePeerChannel.toLocalIso(exchange.expires_at_ms)
      : exchange.expires_at;
    await enqueueDelivery({
      ...(exchange.request_delivery_id ? { deliveryId: exchange.request_delivery_id } : {}),
      kind: "request",
      requestId: exchange.request_id,
      to: exchange.to,
      toLaunch: exchange.to_launch,
      payload: {
        from: exchange.from,
        text: exchange.text,
        ts: exchange.ts,
        expires_at: deliveredExpiresAt,
        depth: exchange.depth,
        post: { channel_id: post.channel_id, message_id: post.message_id },
      },
    });
  }

  const localRequestSenderSide = {
    postRecord: postRequestSenderSide,
    linkRecord: linkRequestSenderSide,
  };

  const localRequestTargetSide = {
    linkChannelId: exchange => exchange.to.conversation_id,
    postRecord: postRequestReceiverSide,
    deliver: deliverRequestReceiverSide,
  };

  async function postRequestPeerSide(exchange, { guildId, senderPost }) {
    const recordPeerPart1Expiry = async ({ messageId, timestamp }) => {
      if (!timestamp || exchange.peer_expiry_fixed) return;
      const part1Ms = Date.parse(timestamp);
      if (!Number.isFinite(part1Ms)) return;
      const expiresAtMs = part1Ms + exchange.timeout_minutes * minuteMs();
      const expiresAt = new Date(expiresAtMs).toISOString();
      await appendBestEffort({
        type: "peer_expiry",
        request_id: exchange.request_id,
        expires_at: expiresAt,
        part1_message_id: messageId,
        part1_timestamp: timestamp,
      });
      if (closed || exchange.state !== "open") return;
      exchange.peer_expiry_fixed = true;
      exchange.expires_at = expiresAt;
      exchange.expires_at_ms = expiresAtMs;
      scheduleExpiry(exchange);
    };

    const existingPart1 = exchange.peer_post_parts[0];
    if (existingPart1?.message_id && !exchange.peer_expiry_fixed) {
      let ts = existingPart1.timestamp;
      if (!ts && exchange.peer_channel_id) {
        ts = await activePeerChannel.fetchMessageTimestamp?.(exchange.peer_channel_id, existingPart1.message_id);
        if (ts) existingPart1.timestamp = ts;
      }
      if (ts) {
        await recordPeerPart1Expiry({ messageId: existingPart1.message_id, timestamp: ts });
      }
    }

    const result = await activePeerChannel.postRequest(exchange, {
      senderPost,
      onPartPosted: async ({ partIndex, partCount, messageId, timestamp }) => {
        exchange.peer_post_parts[partIndex] = { message_id: messageId, timestamp };
        if (partIndex === 0) exchange.resolve_peer_part1?.();
        await appendBestEffort({
          type: "peer_post_part",
          request_id: exchange.request_id,
          kind: "request",
          channel_id: exchange.peer_channel_id,
          part_index: partIndex,
          part_count: partCount,
          message_id: messageId,
          ...(timestamp ? { discord_timestamp: timestamp } : {}),
        });
      },
      onPart1Timestamp: recordPeerPart1Expiry,
    });
    exchange.resolve_peer_part1?.();
    if (!result.ok) {
      if (result.permanent) await failRequest(exchange, result.reason);
      return { ok: false, post: null, counterpartUrl: null };
    }
    exchange.peer_post_done = true;
    return {
      ok: true,
      post: { channel_id: result.channel_id, message_id: result.message_id },
      counterpartUrl: messageLink(guildId, result.channel_id, result.message_id),
    };
  }

  const peerRequestTargetSide = {
    linkChannelId: exchange => exchange.peer_channel_id,
    postRecord: postRequestPeerSide,
    deliver: async () => {},
  };

  function peerRequestKey(fromMachine, requestId) {
    return `${fromMachine}:${requestId}`;
  }

  function isKnownPeerRequest({ messageId }) {
    return Boolean(messageId && seenPeerMessageIds.has(messageId));
  }

  function isSameInboundPeerRequest(existing, { fromMachine, from, targetProject, targetThread, text }) {
    const existingTargetThread = existing?.target_thread ?? existing?.to?.thread_id ?? null;
    return Boolean(
      existing
      && existing.from?.machine === fromMachine
      && existing.from?.project === from.project
      && existing.from?.provider === from.provider
      && existing.from?.conversation_id === from.conversation_id
      && (existing.from?.thread_id ?? null) === (from.thread_id ?? null)
      && existing.to?.project === targetProject
      && existingTargetThread === (targetThread ?? null)
      && existing.text === text,
    );
  }

  async function resolveInboundPeerTarget(targetRoute, threadSpec) {
    if (!threadSpec) {
      const to = conversationOf(targetRoute);
      return { ok: true, to, targetListener: findListener(to), archived: false };
    }
    if (isId(threadSpec)) {
      const byId = await fetchChannel(threadSpec);
      if (isProjectPublicThread(byId, targetRoute)) {
        const listener = findListener({ project: targetRoute.project, conversation_id: threadSpec, thread_id: threadSpec });
        const to = {
          project: targetRoute.project,
          provider: listener?.route.type ?? targetRoute.type,
          conversation_id: threadSpec,
          thread_id: threadSpec,
          thread_name: channelName(byId),
        };
        return { ok: true, to, targetListener: listener, archived: Boolean(byId.archived) };
      }
    }
    const matches = [];
    for (const connection of listThreadListeners(targetRoute.project)) {
      const channel = await fetchChannel(connection.route.thread_id);
      if (channel && channelName(channel) === threadSpec) matches.push({ connection, channel });
    }
    if (matches.length === 0) {
      return {
        ok: false,
        code: "unknown_target",
        emoji: PEER_MARK_UNKNOWN_TARGET,
        message: `unknown target: ${targetRoute.project}/${threadSpec}`,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: "ambiguous_target",
        emoji: PEER_MARK_AMBIGUOUS_TARGET,
        message: `ambiguous target: multiple live threads in ${targetRoute.project} are named ${threadSpec}`,
      };
    }
    const [{ connection, channel }] = matches;
    const threadId = connection.route.thread_id;
    const to = {
      project: targetRoute.project,
      provider: connection.route.type,
      conversation_id: threadId,
      thread_id: threadId,
      thread_name: channelName(channel),
    };
    return { ok: true, to, targetListener: connection, archived: Boolean(channel.archived) };
  }

  function recordSeenPeer({ fromMachine, requestId, messageIds = [], outcome = null, code = null, emoji = null }) {
    for (const id of messageIds) {
      if (id) seenPeerMessageIds.add(id);
    }
    if (!fromMachine || !requestId) return;
    const key = peerRequestKey(fromMachine, requestId);
    if (outcome === "taken") {
      seenPeerRequests.set(key, { outcome: "taken" });
    } else if (outcome === "refused" && !seenPeerRequests.has(key)) {
      const mark = emoji ?? peerMarkForRefusalCode(code);
      if (mark) seenPeerRequests.set(key, { outcome: "refused", code, emoji: mark });
    }
  }

  async function markPeerPart1({ channelId, messageId, emoji, requestId, code = null }) {
    const key = `${channelId}:${messageId}:${normalizeEmoji(emoji)}`;
    if (placedPeerMarks.has(key)) return true;
    const settled = await activePeerChannel.markMessage(channelId, messageId, emoji, requestId);
    if (!settled) return false;
    placedPeerMarks.add(key);
    await appendBestEffort({
      type: "peer_mark",
      request_id: requestId,
      channel_id: channelId,
      message_id: messageId,
      emoji,
      direction: "placed",
      ...(code ? { code } : {}),
    });
    return true;
  }

  async function publishInboundPeerRequest(exchange, { guildId, senderPost }) {
    if (exchange.peer_channel_id) {
      let allSettled = true;
      for (const messageId of peerPart1MessageIds(exchange)) {
        const settled = await markPeerPart1({
          channelId: exchange.peer_channel_id,
          messageId,
          emoji: PEER_MARK_TAKEN,
          requestId: exchange.request_id,
        });
        if (!settled) allSettled = false;
      }
      if (allSettled) exchange.marks.add(`peer:${PEER_MARK_TAKEN}`);
    }
    if (closed || exchange.state !== "open") return;

    const senderUrl = senderPost?.channel_id && senderPost?.message_id
      ? messageLink(guildId, senderPost.channel_id, senderPost.message_id)
      : undefined;
    const target = await postRequestReceiverSide(exchange, { guildId, senderUrl });
    if (!target.ok) return;

    await deliverRequestReceiverSide(exchange, { post: target.post });
  }

  function buildInboundRefuse({
    from,
    targetLabel,
    requestId,
    idempotencyKey,
    peerChannelId,
    part1MessageId,
    extraPart1MessageIds = [],
    fromMachine,
    partMessageIds,
  }) {
    const markIds = [part1MessageId, ...extraPart1MessageIds.filter((id) => id && id !== part1MessageId)];
    const seenIds = [...partMessageIds, ...extraPart1MessageIds];
    return async ({ code, emoji, message, to = null, recordPair = true }) => {
      try {
        await recordRefusal({
          op: "agent_request",
          from,
          to,
          target: targetLabel,
          requestId,
          code,
          message,
          idempotencyKey,
          peerChannelId,
          peerMessageId: part1MessageId,
        });
      } catch (error) {
        log?.(`peer_request_refusal_ledger_failed id=${requestId} code=${code} error=${error.message}`);
        return;
      }
      recordSeenPeer({
        fromMachine: recordPair ? fromMachine : null,
        requestId: recordPair ? requestId : null,
        messageIds: seenIds,
        ...(recordPair ? { outcome: "refused", code, emoji } : {}),
      });
      for (const messageId of markIds) {
        await markPeerPart1({
          channelId: peerChannelId,
          messageId,
          emoji,
          requestId,
          code,
        });
      }
    };
  }

  async function handleInboundPeerRequestPart1(part1) {
    if (closed) return true;
    const {
      peerChannelId,
      fromMachine,
      requestId,
      part1MessageId,
      part1TimestampMs,
      from: rawFrom,
      target: rawTarget,
      timeoutMinutes,
      chars,
    } = part1;

    if (seenPeerMessageIds.has(part1MessageId) || pendingSettleRequests.has(part1MessageId)) return true;

    if (!activePeerChannel.hasClockSample() || part1TimestampMs > activePeerChannel.discordNowMs() + 1000) {
      await activePeerChannel.syncClock({ force: activePeerChannel.hasClockSample() });
    }
    const cappedTimeoutMinutes = Math.min(timeoutMinutes, MAX_TIMEOUT_MINUTES);
    const expiresAtMs = part1TimestampMs + cappedTimeoutMinutes * minuteMs();
    if (activePeerChannel.discordNowMs() > expiresAtMs) return true;

    const priorDecision = seenPeerRequests.get(peerRequestKey(fromMachine, requestId));
    if (priorDecision?.outcome === "refused" && !exchanges.has(requestId)) {
      if (ledger.error() !== null) {
        log?.(`peer_request_skipped_ledger_unavailable id=${requestId} from=${fromMachine}:${rawFrom.project}`);
        return true;
      }
      recordSeenPeer({ messageIds: [part1MessageId] });
      await markPeerPart1({
        channelId: peerChannelId,
        messageId: part1MessageId,
        emoji: priorDecision.emoji,
        requestId,
        code: priorDecision.code,
      });
      return true;
    }

    const table = getTable?.() ?? null;
    const limits = table?.agentMessageLimits ?? DEFAULT_LIMITS;
    if (typeof chars !== "number" || chars <= limits.max_characters) return false;
    if (typeof part1.bodyLength === "number" && part1.bodyLength > chars) return false;

    if (ledger.error() !== null) {
      log?.(`peer_request_skipped_ledger_unavailable id=${requestId} from=${fromMachine}:${rawFrom.project}`);
      return true;
    }

    const from = {
      project: rawFrom.project,
      provider: rawFrom.provider,
      conversation_id: rawFrom.conversation_id,
      machine: fromMachine,
      ...(rawFrom.thread_id
        ? { thread_id: rawFrom.thread_id, thread_name: rawFrom.thread_name ?? null }
        : {}),
    };
    const targetLabel = rawTarget.thread ? `${rawTarget.project}/${rawTarget.thread}` : rawTarget.project;
    const idempotencyKey = `peer:${fromMachine}:${part1MessageId}`;
    const refuseInbound = buildInboundRefuse({
      from,
      targetLabel,
      requestId,
      idempotencyKey,
      peerChannelId,
      part1MessageId,
      fromMachine,
      partMessageIds: [part1MessageId],
    });

    const targetRoute = table?.projects?.get(rawTarget.project) ?? null;
    const acceptKey = `${fromMachine}:${rawFrom.project}`;
    if (!targetRoute || targetRoute.remote || !targetRoute.agent_message_accepts?.has(acceptKey)) {
      await refuseInbound({
        code: "not_accepted",
        emoji: PEER_MARK_NOT_ACCEPTED,
        message: `${rawTarget.project} does not accept Agent Requests from ${acceptKey}`,
      });
      return true;
    }

    const resolved = await resolveInboundPeerTarget(targetRoute, rawTarget.thread);
    if (!resolved.ok) {
      if (
        resolved.code === "unknown_target"
        && rawTarget.thread
        && part1.fromStartupCatchUp
        && startupSettleDeadlineMs !== null
        && Date.now() < startupSettleDeadlineMs
      ) {
        return false;
      }
      await refuseInbound({
        code: resolved.code,
        emoji: resolved.emoji,
        message: resolved.message,
      });
      return true;
    }

    await refuseInbound({
      code: "text_too_long",
      emoji: PEER_MARK_TEXT_TOO_LONG,
      message: `text exceeds max_characters limit (${limits.max_characters})`,
      to: resolved.to,
    });
    return true;
  }

  async function handleInboundPeerRequest(inbound) {
    if (closed) return;
    const {
      peerChannelId,
      fromMachine,
      requestId,
      part1MessageId,
      extraPart1MessageIds = [],
      part1TimestampMs,
      part1Timestamp,
      partMessageIds,
      from: rawFrom,
      target: rawTarget,
      depth,
      timeoutMinutes,
      chars,
      sha256,
      senderPost,
      text,
    } = inbound;

    if (seenPeerMessageIds.has(part1MessageId) || pendingSettleRequests.has(part1MessageId)) return;

    const cappedTimeoutMinutes = Math.min(timeoutMinutes, MAX_TIMEOUT_MINUTES);
    const expiresAtMs = part1TimestampMs + cappedTimeoutMinutes * minuteMs();
    const uncertaintyMs = activePeerChannel.clockUncertaintyMs?.() ?? 0;
    if (
      !activePeerChannel.hasClockSample()
      || part1TimestampMs > activePeerChannel.discordNowMs() + 1000
      || (uncertaintyMs > 0 && expiresAtMs - activePeerChannel.discordNowMs() <= uncertaintyMs)
    ) {
      await activePeerChannel.syncClock({ force: activePeerChannel.hasClockSample() });
    }
    if (activePeerChannel.discordNowMs() > expiresAtMs) return;

    if (ledger.error() !== null) {
      log?.(`peer_request_skipped_ledger_unavailable id=${requestId} from=${fromMachine}:${rawFrom.project}`);
      return;
    }

    const from = {
      project: rawFrom.project,
      provider: rawFrom.provider,
      conversation_id: rawFrom.conversation_id,
      machine: fromMachine,
      ...(rawFrom.thread_id
        ? { thread_id: rawFrom.thread_id, thread_name: rawFrom.thread_name ?? null }
        : {}),
    };
    const targetLabel = rawTarget.thread ? `${rawTarget.project}/${rawTarget.thread}` : rawTarget.project;
    const idempotencyKey = `peer:${fromMachine}:${part1MessageId}`;
    const refuseInbound = buildInboundRefuse({
      from,
      targetLabel,
      requestId,
      idempotencyKey,
      peerChannelId,
      part1MessageId,
      extraPart1MessageIds,
      fromMachine,
      partMessageIds,
    });

    // Integrity check runs before all other checks so corrupted envelopes always
    // receive ⚠️ (`request_failed`) and no later check reads unverified fields.
    if (
      typeof chars !== "number"
      || text.length !== chars
      || typeof sha256 !== "string"
      || sha256Hex(text) !== sha256
    ) {
      await refuseInbound({
        code: "request_failed",
        emoji: PEER_MARK_FAILED,
        message: `peer request ${requestId} failed integrity check`,
        recordPair: !exchanges.has(requestId),
      });
      return;
    }

    const existingExchange = exchanges.get(requestId);
    if (existingExchange && isSameInboundPeerRequest(existingExchange, {
      fromMachine,
      from: rawFrom,
      targetProject: rawTarget.project,
      targetThread: rawTarget.thread ?? null,
      text,
    })) {
      const duplicatePart1Ids = [
        part1MessageId,
        ...extraPart1MessageIds.filter((id) => id && id !== part1MessageId),
      ];
      recordSeenPeer({
        fromMachine,
        requestId,
        messageIds: [...partMessageIds, ...extraPart1MessageIds],
        outcome: "taken",
      });
      for (const messageId of duplicatePart1Ids) {
        if (messageId && messageId !== existingExchange.peer_message_id) {
          existingExchange.peer_extra_part1_ids?.add(messageId);
        }
        await markPeerPart1({
          channelId: peerChannelId,
          messageId,
          emoji: PEER_MARK_TAKEN,
          requestId,
        });
        if (!closed && existingExchange.state === "failed") {
          await markPeerPart1({
            channelId: peerChannelId,
            messageId,
            emoji: PEER_MARK_FAILED,
            requestId,
            code: "request_failed",
          });
        }
      }
      return;
    }

    const priorDecision = seenPeerRequests.get(peerRequestKey(fromMachine, requestId));
    if (priorDecision?.outcome === "refused" && !exchanges.has(requestId)) {
      recordSeenPeer({ messageIds: [...partMessageIds, ...extraPart1MessageIds] });
      const duplicatePart1Ids = [
        part1MessageId,
        ...extraPart1MessageIds.filter((id) => id && id !== part1MessageId),
      ];
      for (const messageId of duplicatePart1Ids) {
        await markPeerPart1({
          channelId: peerChannelId,
          messageId,
          emoji: priorDecision.emoji,
          requestId,
          code: priorDecision.code,
        });
      }
      return;
    }

    const table = getTable?.() ?? null;
    const targetRoute = table?.projects?.get(rawTarget.project) ?? null;
    const acceptKey = `${fromMachine}:${rawFrom.project}`;
    if (!targetRoute || targetRoute.remote || !targetRoute.agent_message_accepts?.has(acceptKey)) {
      await refuseInbound({
        code: "not_accepted",
        emoji: PEER_MARK_NOT_ACCEPTED,
        message: `${rawTarget.project} does not accept Agent Requests from ${acceptKey}`,
      });
      return;
    }

    const effectiveSettleDeadlineMs = inbound.fromStartupCatchUp
      ? (inbound.settleDeadlineMs ?? startupSettleDeadlineMs ?? (Date.now() + peerSettleDelayMs()))
      : null;
    const canDeferForSettle = () => Boolean(
      effectiveSettleDeadlineMs !== null
      && Date.now() < effectiveSettleDeadlineMs
      && activePeerChannel.discordNowMs() <= expiresAtMs,
    );

    const resolvedTarget = await resolveInboundPeerTarget(targetRoute, rawTarget.thread);
    if (!resolvedTarget.ok) {
      if (resolvedTarget.code === "unknown_target" && rawTarget.thread && canDeferForSettle()) {
        deferInboundPeerRequestForSettle(inbound, expiresAtMs, effectiveSettleDeadlineMs);
        return;
      }
      await refuseInbound({
        code: resolvedTarget.code,
        emoji: resolvedTarget.emoji,
        message: resolvedTarget.message,
      });
      return;
    }

    const { to, targetListener, archived } = resolvedTarget;
    const limits = table?.agentMessageLimits ?? DEFAULT_LIMITS;
    if (typeof chars === "number" && chars > limits.max_characters) {
      await refuseInbound({
        code: "text_too_long",
        emoji: PEER_MARK_TEXT_TOO_LONG,
        message: `text exceeds max_characters limit (${limits.max_characters})`,
        to,
      });
      return;
    }
    if (depth > limits.depth) {
      await refuseInbound({
        code: "depth_exceeded",
        emoji: PEER_MARK_DEPTH_EXCEEDED,
        message: `request depth ${depth} exceeds depth limit (${limits.depth})`,
        to,
      });
      return;
    }

    if (archived) {
      await refuseInbound({
        code: "target_closed",
        emoji: PEER_MARK_TARGET_CLOSED,
        message: `${formatConversationLabel(to)} is archived`,
        to,
      });
      return;
    }
    if (!isCapableListener(targetListener)) {
      if (canDeferForSettle()) {
        deferInboundPeerRequestForSettle(inbound, expiresAtMs, effectiveSettleDeadlineMs);
        return;
      }
      await refuseInbound({
        code: "target_offline",
        emoji: PEER_MARK_TARGET_OFFLINE,
        message: `${formatConversationLabel(to)} has no live agent_messages listener`,
        to,
      });
      return;
    }

    if (exchanges.has(requestId)) {
      await refuseInbound({
        code: "request_failed",
        emoji: PEER_MARK_FAILED,
        message: `request ${requestId} is already known as a different exchange`,
        to,
        recordPair: false,
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(expiresAtMs).toISOString();
    const requestDeliveryId = mintId("del");
    const toLaunch = targetListener.keyFingerprint;

    try {
      await ledger.append({
        type: "request",
        at: nowIso,
        request_id: requestId,
        delivery_id: requestDeliveryId,
        from,
        to,
        to_channel_id: targetRoute.channel_id,
        to_launch: toLaunch,
        peer_channel_id: peerChannelId,
        peer_message_id: part1MessageId,
        peer_part_message_ids: partMessageIds,
        peer_part1_timestamp: part1Timestamp,
        timeout_minutes: cappedTimeoutMinutes,
        ...(rawTarget.thread ? { target_thread: rawTarget.thread } : {}),
        ...(senderPost ? { sender_post: senderPost } : {}),
        text,
        depth,
        expires_at: expiresAt,
        idempotency_key: idempotencyKey,
      });
    } catch (error) {
      log?.(`peer_request_ledger_failed id=${requestId} error=${error.message}`);
      return;
    }

    recordSeenPeer({
      fromMachine,
      requestId,
      messageIds: [...partMessageIds, ...extraPart1MessageIds],
      outcome: "taken",
    });

    const exchange = {
      request_id: requestId,
      request_delivery_id: requestDeliveryId,
      context_pct: undefined,
      state: "open",
      from,
      to,
      from_channel_id: null,
      to_channel_id: targetRoute.channel_id,
      from_launch: null,
      to_launch: toLaunch,
      from_machine: fromMachine,
      to_machine: table?.machineLabel ?? null,
      peer_channel_id: peerChannelId,
      peer_message_id: part1MessageId,
      peer_extra_part1_ids: new Set(extraPart1MessageIds.filter((id) => id && id !== part1MessageId)),
      peer_part1_timestamp: part1Timestamp,
      sender_post_ref: senderPost,
      target_thread: rawTarget.thread ?? null,
      timeout_minutes: cappedTimeoutMinutes,
      peer_expiry_fixed: true,
      peer_post_parts: [],
      peer_post_done: false,
      peer_reply_post_parts: [],
      peer_reply_post_done: false,
      peer_state: null,
      text,
      ts: nowIso,
      depth,
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
      sender_post: null,
      sender_post_chunks: [],
      sender_post_done: false,
      receiver_post: null,
      receiver_post_chunks: [],
      receiver_post_done: false,
      reply_info: null,
      reply_delivery_id: null,
      reply_sender_post: null,
      reply_sender_post_chunks: [],
      reply_sender_post_done: false,
      reply_sender_post_linked_url: null,
      reply_receiver_post: null,
      reply_receiver_post_chunks: [],
      reply_receiver_post_done: false,
      expired_delivery_id: null,
      expired_reason: null,
      expired_at_ms: null,
      pending_fail_reason: null,
      fail_reason: null,
      fail_code: null,
      fail_delivery_id: null,
      fail_at_ms: null,
      marks: new Set(),
      postReady: null,
      replyReady: null,
      timer: null,
      fail_timer: null,
      lock: null,
    };
    exchanges.set(requestId, exchange);

    const guildId = table?.guildId ?? null;
    exchange.postReady = withDeadline(null, () => publishInboundPeerRequest(exchange, {
      guildId,
      senderPost,
    })).catch(error => log?.(`peer_request_publish_failed id=${requestId} error=${error.message}`));
    scheduleExpiry(exchange);

    log?.(`peer_request_taken id=${requestId} from=${fromMachine}:${from.project} to=${to.project}`);
  }

  function isKnownPeerReply({ fromMachine, requestId, messageId }) {
    if (messageId && seenPeerReplyMessageIds.has(messageId)) return true;
    if (fromMachine && requestId && seenPeerReplies.has(peerRequestKey(fromMachine, requestId))) return true;
    return false;
  }

  function recordSeenPeerReply({ fromMachine, requestId, messageIds = [], includePair = true }) {
    for (const id of messageIds) {
      if (id) seenPeerReplyMessageIds.add(id);
    }
    if (includePair && fromMachine && requestId) {
      seenPeerReplies.add(peerRequestKey(fromMachine, requestId));
    }
  }

  async function publishInboundPeerReply(exchange, {
    guildId,
    table,
    peerChannelId,
    part1MessageId,
    from,
    text,
    ts,
    requestPost,
    replyPost,
    deliverReply = true,
  }) {
    if (peerChannelId && part1MessageId) {
      await markPeerPart1({
        channelId: peerChannelId,
        messageId: part1MessageId,
        emoji: PEER_MARK_TAKEN,
        requestId: exchange.request_id,
      });
    }
    if (closed) return;

    const replierUrl = replyPost?.channel_id && replyPost?.message_id
      ? messageLink(guildId, replyPost.channel_id, replyPost.message_id)
      : undefined;
    const asker = await postReplyAskerSide(exchange, { guildId, from, text, replierUrl });

    await markRequestSide(exchange, "sender", MARK_REPLIED);

    if (exchange.sender_post && requestPost?.channel_id && requestPost?.message_id) {
      const senderRoute = routeForConversation(table, exchange.from, exchange.from_channel_id);
      const initialHeader = formatRecordHeader({
        kind: "request",
        direction: "to",
        label: formatConversationLabel(exchange.to),
        requestId: exchange.request_id,
      });
      const firstChunk = formatRecordChunks(initialHeader, exchange.text, {
        reserveHeaderChars: linkSuffixReserve(guildId, exchange.peer_channel_id),
      })[0];
      await linkRequestSenderSide(exchange, {
        senderRoute,
        senderPost: { ...exchange.sender_post, secret: null, firstChunk },
        counterpartUrl: messageLink(guildId, requestPost.channel_id, requestPost.message_id),
      });
    }

    if (deliverReply) {
      await deliverReplyAskerSide(exchange, { from, text, ts, post: asker.post });
    }
  }

  async function handleInboundPeerReply(inbound) {
    if (closed) return;
    const {
      peerChannelId,
      fromMachine,
      requestId,
      part1MessageId,
      lastPartTimestampMs,
      lastPartTimestamp,
      partMessageIds,
      from: rawFrom,
      chars,
      sha256,
      requestPost,
      replyPost,
      text,
    } = inbound;

    if (isKnownPeerReply({ fromMachine, requestId, messageId: part1MessageId })) return;

    const exchange = exchanges.get(requestId);
    if (!exchange || exchange.to?.machine !== fromMachine || exchange.state !== "open") {
      log?.(`peer_reply_ignored id=${requestId} from=${fromMachine} state=${exchange?.state ?? "unknown"} target_machine=${exchange?.to?.machine ?? "-"}`);
      return;
    }

    await waitForPostReady(exchange, recoveryReadyWaitMs());
    if (closed) return;

    let accepted = null;
    await withExchangeLock(exchange, async () => {
      if (closed || exchange.state !== "open" || exchange.to?.machine !== fromMachine) return;
      if (isKnownPeerReply({ fromMachine, requestId, messageId: part1MessageId })) return;

      if (!Number.isFinite(lastPartTimestampMs) || lastPartTimestampMs > exchange.expires_at_ms) {
        log?.(`peer_reply_ignored_late id=${requestId} from=${fromMachine} last_part=${lastPartTimestamp} expires_at=${exchange.expires_at}`);
        return;
      }

      if (
        typeof chars !== "number"
        || text.length !== chars
        || typeof sha256 !== "string"
        || sha256Hex(text) !== sha256
      ) {
        log?.(`peer_reply_integrity_failed id=${requestId} from=${fromMachine}`);
        recordSeenPeerReply({ fromMachine, requestId, messageIds: partMessageIds, includePair: false });
        await markPeerPart1({
          channelId: peerChannelId,
          messageId: part1MessageId,
          emoji: PEER_MARK_FAILED,
          requestId,
          code: "request_failed",
        });
        return;
      }

      if (ledger.error() !== null) {
        log?.(`peer_reply_skipped_ledger_unavailable id=${requestId} from=${fromMachine}`);
        return;
      }

      const from = {
        project: rawFrom.project,
        provider: rawFrom.provider,
        conversation_id: rawFrom.conversation_id,
        machine: fromMachine,
        ...(rawFrom.thread_id
          ? { thread_id: rawFrom.thread_id, thread_name: rawFrom.thread_name ?? null }
          : {}),
      };
      const senderListener = findListener(exchange.from);
      const deliveredToLive = Boolean(
        isCapableListener(senderListener) && senderListener.keyFingerprint === exchange.from_launch,
      );
      const ts = new Date().toISOString();
      const replyDeliveryId = mintId("del");
      const idempotencyKey = `peer:${fromMachine}:${part1MessageId}`;

      try {
        await ledger.append({
          type: "reply",
          at: ts,
          request_id: exchange.request_id,
          delivery_id: replyDeliveryId,
          from,
          to: exchange.from,
          text,
          idempotency_key: idempotencyKey,
          delivered_to_live_session: deliveredToLive,
          peer_channel_id: peerChannelId,
          peer_message_id: part1MessageId,
          peer_part_message_ids: partMessageIds,
          peer_last_part_timestamp: lastPartTimestamp,
          ...(requestPost ? { request_post: requestPost } : {}),
          ...(replyPost ? { reply_post: replyPost } : {}),
        });
      } catch (error) {
        log?.(`peer_reply_ledger_failed id=${requestId} error=${error.message}`);
        return;
      }

      clearExpiry(exchange);
      clearFailRetry(exchange);
      exchange.state = "replied";
      exchange.peer_state = "received";
      exchange.reply_delivery_id = replyDeliveryId;
      exchange.reply_info = { from, text, ts, contextPct: undefined };
      exchange.peer_reply_channel_id = peerChannelId;
      exchange.peer_reply_message_id = part1MessageId;
      exchange.peer_reply_request_post = requestPost ?? null;
      exchange.peer_reply_post = replyPost ?? null;
      recordSeenPeerReply({ fromMachine, requestId, messageIds: partMessageIds });
      accepted = { from, ts };
    });

    if (!accepted || closed) return;
    const table = getTable?.() ?? null;
    const guildId = table?.guildId ?? null;
    await withDeadline(null, () => publishInboundPeerReply(exchange, {
      guildId,
      table,
      peerChannelId,
      part1MessageId,
      from: accepted.from,
      text,
      ts: accepted.ts,
      requestPost,
      replyPost,
    })).catch(error => log?.(`peer_reply_publish_failed id=${requestId} error=${error.message}`));

    log?.(`peer_reply_received id=${requestId} from=${fromMachine}:${accepted.from.project} to=${exchange.from.project}`);
  }

  function findOutboundPeerExchangeByPart1({ peerChannelId, fromMachine, messageId }) {
    for (const exchange of exchanges.values()) {
      if (
        exchange.to?.machine === fromMachine
        && exchange.peer_channel_id === peerChannelId
        && exchange.peer_post_parts[0]?.message_id === messageId
      ) {
        return exchange;
      }
    }
    return null;
  }

  async function waitForPendingPeerPart1(fromMachine, peerChannelId) {
    const pending = [];
    for (const exchange of exchanges.values()) {
      if (
        exchange.state === "open"
        && exchange.to?.machine === fromMachine
        && exchange.peer_channel_id === peerChannelId
        && !exchange.peer_post_parts[0]?.message_id
        && exchange.peer_part1_ready
      ) {
        pending.push(exchange.peer_part1_ready);
      }
    }
    if (pending.length === 0) return;
    let timer = null;
    const timedOut = new Promise(resolve => {
      timer = trackTimeout(resolve, recoveryReadyWaitMs());
    });
    try {
      await Promise.race([Promise.all(pending), timedOut]);
    } finally {
      clearTrackedTimeout(timer);
    }
  }

  async function handleInboundPeerReaction({ peerChannelId, fromMachine, messageId, emoji }) {
    if (closed) return;
    const isTakenMark = normalizeEmoji(emoji) === normalizeEmoji(PEER_MARK_TAKEN);
    const refusalCode = isTakenMark ? null : refusalCodeForPeerMark(emoji);
    if (!isTakenMark && !refusalCode) return;

    let exchange = findOutboundPeerExchangeByPart1({ peerChannelId, fromMachine, messageId });
    if (!exchange) {
      await waitForPendingPeerPart1(fromMachine, peerChannelId);
      if (closed) return;
      exchange = findOutboundPeerExchangeByPart1({ peerChannelId, fromMachine, messageId });
    }
    if (!exchange || exchange.state !== "open") return;

    if (ledger.error() !== null) {
      log?.(`peer_mark_skipped_ledger_unavailable id=${exchange.request_id} from=${fromMachine} code=${refusalCode ?? "taken"}`);
      return;
    }

    if (isTakenMark) {
      const updated = await withExchangeLock(exchange, async () => {
        if (closed || exchange.state !== "open" || exchange.to?.machine !== fromMachine) return false;
        if (exchange.peer_state === "received") return false;
        const recorded = await appendBestEffort({
          type: "peer_mark",
          request_id: exchange.request_id,
          channel_id: peerChannelId,
          message_id: messageId,
          emoji,
          direction: "received",
        });
        if (!recorded) return false;
        exchange.peer_state = "received";
        return true;
      });
      if (updated) {
        log?.(`peer_request_taken id=${exchange.request_id} by=${fromMachine}`);
      }
      return;
    }

    const reason = `peer machine ${fromMachine} refused request (${refusalCode})`;
    const failed = await withExchangeLock(exchange, async () => {
      if (closed || exchange.state !== "open" || exchange.to?.machine !== fromMachine) return false;
      await appendBestEffort({
        type: "peer_mark",
        request_id: exchange.request_id,
        channel_id: peerChannelId,
        message_id: messageId,
        emoji,
        direction: "received",
        code: refusalCode,
      });
      return transitionToFailed(exchange, reason, { bestEffort: true, code: refusalCode });
    });
    if (!failed || closed) return;

    await withDeadline(null, () => notifyFailed(exchange, reason, { code: refusalCode }));
    log?.(`peer_request_refused id=${exchange.request_id} by=${fromMachine} code=${refusalCode}`);
  }

  activePeerChannel.setHandlers?.({
    onRequest: handleInboundPeerRequest,
    onRequestPart1: handleInboundPeerRequestPart1,
    onReply: handleInboundPeerReply,
    onReaction: handleInboundPeerReaction,
    onClockUpdated: rescheduleDiscordClockExchanges,
    onCatchUpFinished: rescheduleAllDiscordClockExchanges,
    getOpenOutboundPeerRequests,
    isKnownRequest: isKnownPeerRequest,
    isKnownReply: isKnownPeerReply,
  });

  async function publishRequest(exchange, {
    guildId,
    senderRoute,
    contextPct,
    senderSide = localRequestSenderSide,
    targetSide = localRequestTargetSide,
  }) {
    const sender = await senderSide.postRecord(exchange, {
      guildId,
      senderRoute,
      contextPct,
      linkChannelId: targetSide.linkChannelId(exchange),
    });
    if (!sender.ok) return;

    const target = await targetSide.postRecord(exchange, {
      guildId,
      senderPost: sender.post,
      senderUrl: sender.url,
    });
    if (!target.ok) return;

    await senderSide.linkRecord(exchange, {
      senderRoute,
      senderPost: sender.post,
      counterpartUrl: target.counterpartUrl,
    });

    await targetSide.deliver(exchange, { post: target.post });
  }

  async function postReplyReplierSide(exchange, { guildId, replierRoute, from, text, contextPct, linkChannelId }) {
    const header = formatRecordHeader({
      kind: "reply",
      direction: "to",
      label: formatConversationLabel(exchange.from),
      requestId: exchange.request_id,
    });
    const result = await postExchangeRecord(exchange, {
      kind: "reply",
      side: "sender",
      conversation: from,
      route: replierRoute,
      header,
      text,
      contextPct,
      reserveHeaderChars: linkSuffixReserve(guildId, linkChannelId),
      recordMissingRoute: true,
      markDoneOnFailure: true,
    });
    const post = result.post;
    return {
      post,
      url: post ? messageLink(guildId, post.channel_id, post.message_id) : undefined,
    };
  }

  async function linkReplyReplierSide(exchange, { from, replierRoute, replierPost, counterpartUrl }) {
    await linkWebhookRecord(exchange, {
      kind: "reply",
      conversation: from,
      route: replierRoute,
      post: replierPost,
      targetLabel: formatConversationLabel(exchange.from),
      counterpartUrl,
    });
  }

  async function postReplyAskerSide(exchange, { guildId, from, text, replierUrl }) {
    const header = formatRecordHeader({
      kind: "reply",
      direction: "from",
      label: formatConversationLabel(from),
      requestId: exchange.request_id,
      counterpartUrl: replierUrl,
    });
    const result = await postExchangeRecord(exchange, {
      kind: "reply",
      side: "receiver",
      conversation: exchange.from,
      header,
      text,
      markDoneOnFailure: true,
    });
    const post = result.post;
    return {
      post,
      counterpartUrl: post ? messageLink(guildId, post.channel_id, post.message_id) : null,
    };
  }

  async function deliverReplyAskerSide(exchange, { from, text, ts, post }) {
    if (closed) return;
    await enqueueDelivery({
      ...(exchange.reply_delivery_id ? { deliveryId: exchange.reply_delivery_id } : {}),
      kind: "reply",
      requestId: exchange.request_id,
      to: exchange.from,
      toLaunch: exchange.from_launch,
      payload: {
        from,
        text,
        ts,
        post: post ? { channel_id: post.channel_id, message_id: post.message_id } : null,
      },
    });
  }

  const localReplyReplierSide = {
    postRecord: postReplyReplierSide,
    linkRecord: linkReplyReplierSide,
    markRequest: exchange => markRequestSide(exchange, "receiver", MARK_REPLIED),
  };

  const localReplyAskerSide = {
    linkChannelId: exchange => exchange.from.conversation_id,
    postRecord: postReplyAskerSide,
    markRequest: exchange => markRequestSide(exchange, "sender", MARK_REPLIED),
    deliver: deliverReplyAskerSide,
  };

  async function publishReply(exchange, {
    guildId,
    replierRoute,
    from,
    text,
    contextPct,
    ts,
    replierSide = localReplyReplierSide,
    askerSide = localReplyAskerSide,
  }) {
    const replier = await replierSide.postRecord(exchange, {
      guildId,
      replierRoute,
      from,
      text,
      contextPct,
      linkChannelId: askerSide.linkChannelId(exchange),
    });

    const asker = await askerSide.postRecord(exchange, {
      guildId,
      from,
      text,
      replierPost: replier.post,
      replierUrl: replier.url,
    });

    await replierSide.linkRecord(exchange, {
      from,
      replierRoute,
      replierPost: replier.post,
      counterpartUrl: asker.counterpartUrl,
    });

    await askerSide.markRequest(exchange);
    await replierSide.markRequest(exchange);

    await askerSide.deliver(exchange, { from, text, ts, post: asker.post });
  }

  async function runRecoveredRequestPublish(exchange) {
    if (closed) return;
    if (exchange.state !== "open" && exchange.state !== "expired" && exchange.state !== "replied") return;
    const table = getTable?.() ?? null;
    if (exchange.to?.machine) {
      if (!activePeerChannel.hasClockSample()) {
        await activePeerChannel.syncClock();
      }
      if (closed) return;
      if (!exchange.from_machine) exchange.from_machine = table?.machineLabel ?? null;
      if (!exchange.peer_channel_id) exchange.peer_channel_id = table?.peerChannelId ?? null;
      if (!exchange.peer_post_parts[0]?.message_id && !exchange.peer_part1_ready) {
        let resolvePart1 = null;
        exchange.peer_part1_ready = new Promise(resolve => { resolvePart1 = resolve; });
        exchange.resolve_peer_part1 = resolvePart1;
      }
      const senderRoute = routeForConversation(table, exchange.from, exchange.from_channel_id);
      try {
        await withDeadline(null, () => publishRequest(exchange, {
          guildId: table?.guildId ?? null,
          senderRoute,
          contextPct: exchange.context_pct,
          targetSide: peerRequestTargetSide,
        }));
      } finally {
        exchange.resolve_peer_part1?.();
      }
      if (closed) return;
      if (exchange.state === "expired") {
        await withDeadline(null, () => markExpiredPosts(exchange));
      } else if (exchange.state === "replied") {
        await withDeadline(null, () => markRepliedPosts(exchange));
      }
      return;
    }
    const targetRoute = table?.projects.get(exchange.to.project);
    if (!targetRoute || targetRoute.remote || targetRoute.channel_id !== exchange.to_channel_id) {
      if (exchange.state === "open") {
        await withDeadline(null, () => failRequest(exchange, `target project ${exchange.to.project} is no longer available`));
      }
      return;
    }
    if (exchange.from?.machine) {
      if (!activePeerChannel.hasClockSample()) {
        await activePeerChannel.syncClock();
      }
      if (closed) return;
      await withDeadline(null, () => publishInboundPeerRequest(exchange, {
        guildId: table?.guildId ?? null,
        senderPost: exchange.sender_post_ref ?? null,
      }));
      if (closed) return;
      if (exchange.state === "expired") {
        await withDeadline(null, () => markExpiredPosts(exchange));
      } else if (exchange.state === "replied") {
        await withDeadline(null, () => markRepliedPosts(exchange));
      }
      return;
    }
    const senderRoute = routeForConversation(table, exchange.from, exchange.from_channel_id);
    await withDeadline(null, () => publishRequest(exchange, {
      guildId: table?.guildId ?? null,
      senderRoute,
      contextPct: exchange.context_pct,
    }));
    if (closed) return;
    if (exchange.state === "expired") {
      await withDeadline(null, () => markExpiredPosts(exchange));
    } else if (exchange.state === "replied") {
      await withDeadline(null, () => markRepliedPosts(exchange));
    }
  }

  async function recoverRequestPublish(exchange) {
    const remainingMs = exchange.expires_at_ms - Date.now();
    const waitMs = remainingMs > 0
      ? Math.min(recoveryReadyWaitMs(), remainingMs)
      : recoveryReadyWaitMs();
    if (!(await waitForGatewayReady(waitMs))) {
      whenGatewayReady(() => runRecoveredRequestPublish(exchange));
      return;
    }
    await runRecoveredRequestPublish(exchange);
  }

  async function finishOutboundPeerReply(exchange, {
    table,
    guildId,
    replierRoute,
    from,
    replyText,
    ts,
    contextPct,
    fromLaunch,
    idempotencyKey,
  }) {
    if (!activePeerChannel.hasClockSample()) {
      await activePeerChannel.syncClock();
    }
    if (closed) return { ok: false, closed: true };

    const ownMachine = table?.machineLabel ?? exchange.to_machine;
    const replier = await withDeadline(null, () => postReplyReplierSide(exchange, {
      guildId,
      replierRoute,
      from,
      text: replyText,
      contextPct,
      linkChannelId: exchange.peer_channel_id,
    }));
    if (closed) return { ok: false, closed: true };

    const peerResult = await withDeadline(null, () => activePeerChannel.postReply(exchange, {
      from,
      text: replyText,
      requestPost: exchange.receiver_post,
      replyPost: replier.post,
      ownMachine,
      onPartPosted: async ({ partIndex, partCount, messageId, timestamp }) => {
        exchange.peer_reply_post_parts[partIndex] = { message_id: messageId, timestamp };
        await appendBestEffort({
          type: "peer_post_part",
          request_id: exchange.request_id,
          kind: "reply",
          channel_id: exchange.peer_channel_id,
          part_index: partIndex,
          part_count: partCount,
          message_id: messageId,
          ...(timestamp ? { discord_timestamp: timestamp } : {}),
        });
      },
    }));
    if (closed) return { ok: false, closed: true };

    const isLate = !peerResult.ok
      ? Boolean(peerResult.expired)
      : (!Number.isFinite(peerResult.lastPartTimestampMs) || peerResult.lastPartTimestampMs > exchange.expires_at_ms);

    const cacheKey = fromLaunch && idempotencyKey
      ? idempotencyKeyFromParts("agent_reply", from.project, from.conversation_id, fromLaunch, idempotencyKey)
      : null;

    if (isLate) {
      if (exchange.state !== "expired") {
        await transitionToExpired(exchange, { bestEffort: true });
      }
      await withDeadline(null, async () => {
        await markRequestSide(exchange, "receiver", MARK_FAILED);
        await markReplySide(exchange, "sender", MARK_FAILED);
      });
      const message = `request ${exchange.request_id} has expired`;
      if (cacheKey) {
        storeIdempotency(cacheKey, {
          at_ms: Date.now(),
          ok: false,
          code: "request_expired",
          message,
        });
      }
      await recordRefusal({
        op: "agent_reply", from, to: exchange.from, requestId: exchange.request_id,
        code: "request_expired", message, fromLaunch, idempotencyKey,
      }).catch(error => log?.(`peer_reply_refusal_ledger_failed id=${exchange.request_id} error=${error.message}`));
      return { ok: false, code: "request_expired", message };
    }

    if (!peerResult.ok) {
      const reason = peerResult.reason ?? "Peer Channel reply post failed";
      if (exchange.state !== "failed") {
        await transitionToFailed(exchange, reason, { bestEffort: true });
      }
      await withDeadline(null, () => notifyFailed(exchange, reason));
      const message = `request ${exchange.request_id} failed: ${reason}`;
      if (cacheKey) {
        storeIdempotency(cacheKey, {
          at_ms: Date.now(),
          ok: false,
          code: "request_failed",
          message,
        });
      }
      await recordRefusal({
        op: "agent_reply", from, to: exchange.from, requestId: exchange.request_id,
        code: "request_failed", message, fromLaunch, idempotencyKey,
      }).catch(error => log?.(`peer_reply_refusal_ledger_failed id=${exchange.request_id} error=${error.message}`));
      return { ok: false, code: "request_failed", message };
    }

    exchange.peer_reply_post_done = true;
    exchange.state = "replied";
    exchange.reply_info = {
      from,
      text: replyText,
      ts,
      contextPct,
      from_launch: fromLaunch ?? exchange.reply_info?.from_launch ?? null,
      idempotency_key: idempotencyKey ?? exchange.reply_info?.idempotency_key ?? null,
    };

    const result = peerReplyResult(exchange.request_id, exchange.from.machine);
    if (cacheKey) {
      storeIdempotency(cacheKey, {
        at_ms: Date.now(),
        ok: true,
        result: { ...result },
      });
    }

    await withDeadline(null, async () => {
      await linkReplyReplierSide(exchange, {
        from,
        replierRoute,
        replierPost: replier.post,
        counterpartUrl: messageLink(guildId, peerResult.channel_id, peerResult.message_id),
      });
      await markRequestSide(exchange, "receiver", MARK_REPLIED);
    });

    log?.(`agent_reply id=${exchange.request_id} from=${from.project} to=${exchange.from.machine}:${exchange.from.project} peer=true`);
    return { ok: true, result };
  }

  async function runRecoveredReplyPublish(exchange) {
    if (closed || exchange.state !== "replied" || !exchange.reply_info) return;
    const table = getTable?.() ?? null;
    const { from, text, ts, contextPct } = exchange.reply_info;
    if (exchange.from?.machine) {
      await withExchangeLock(exchange, async () => {
        if (closed || exchange.state !== "replied" || !exchange.reply_info) return;
        if (
          exchange.reply_sender_post_done
          && exchange.peer_reply_post_done
          && (!exchange.reply_sender_post || exchange.reply_sender_post_linked_url)
          && (!exchange.receiver_post || exchange.marks.has(`receiver:${MARK_REPLIED}`))
        ) {
          return;
        }
        const currentTable = getTable?.() ?? table;
        const replierRoute = routeForConversation(currentTable, from, exchange.to_channel_id);
        await finishOutboundPeerReply(exchange, {
          table: currentTable,
          guildId: currentTable?.guildId ?? null,
          replierRoute,
          from,
          replyText: text,
          ts,
          contextPct,
          fromLaunch: exchange.reply_info.from_launch ?? null,
          idempotencyKey: exchange.reply_info.idempotency_key ?? null,
        });
      });
      return;
    }
    if (exchange.to?.machine && from?.machine) {
      await withDeadline(null, () => publishInboundPeerReply(exchange, {
        guildId: table?.guildId ?? null,
        table,
        peerChannelId: exchange.peer_reply_channel_id ?? exchange.peer_channel_id,
        part1MessageId: exchange.peer_reply_message_id,
        from,
        text,
        ts,
        requestPost: exchange.peer_reply_request_post ?? null,
        replyPost: exchange.peer_reply_post ?? null,
        deliverReply: exchange.reply_recover_deliver !== false,
      }));
      return;
    }
    const replierRoute = routeForConversation(table, from, exchange.to_channel_id);
    await withDeadline(null, () => publishReply(exchange, {
      guildId: table?.guildId ?? null,
      replierRoute,
      from,
      text,
      contextPct,
      ts,
    }));
  }

  async function recoverReplyPublish(exchange) {
    if (!(await waitForGatewayReady(recoveryReadyWaitMs()))) {
      const deferred = whenGatewayReady(() => runRecoveredReplyPublish(exchange));
      if (deferred) exchange.replyReady = deferred;
      return;
    }
    await runRecoveredReplyPublish(exchange);
  }

  async function runRecoveredFailedNotice(exchange, { deliverNotice }) {
    if (closed || exchange.state !== "failed") return;
    await withDeadline(null, async () => {
      if (deliverNotice || exchange.from?.machine) {
        await notifyFailed(exchange, exchange.fail_reason ?? "request failed");
      } else {
        await markExpiredPosts(exchange);
      }
    });
  }

  async function recoverFailedNotice(exchange, { deliverNotice = true } = {}) {
    if (!(await waitForGatewayReady(recoveryReadyWaitMs()))) {
      whenGatewayReady(() => runRecoveredFailedNotice(exchange, { deliverNotice }));
      return;
    }
    await runRecoveredFailedNotice(exchange, { deliverNotice });
  }

  async function runRecoveredExpiredNotice(exchange, { deliverNotice }) {
    if (closed || exchange.state !== "expired") return;
    await withDeadline(null, () => notifyExpired(exchange, { deliverNotice }));
  }

  async function recoverExpiredNotice(exchange, { deliverNotice = true } = {}) {
    if (!(await waitForGatewayReady(recoveryReadyWaitMs()))) {
      whenGatewayReady(() => runRecoveredExpiredNotice(exchange, { deliverNotice }));
      return;
    }
    await runRecoveredExpiredNotice(exchange, { deliverNotice });
  }

  async function runRecoveredPeerRefusalMark(refusal) {
    if (closed) return;
    await withDeadline(null, () => markPeerPart1({
      channelId: refusal.channelId,
      messageId: refusal.messageId,
      emoji: refusal.emoji,
      requestId: refusal.requestId,
      code: refusal.code,
    }));
  }

  async function recoverPeerRefusalMark(refusal) {
    if (!(await waitForGatewayReady(recoveryReadyWaitMs()))) {
      whenGatewayReady(() => runRecoveredPeerRefusalMark(refusal));
      return;
    }
    await runRecoveredPeerRefusalMark(refusal);
  }

  async function publishUndelivered({ requestId, from, to, text, code, senderRoute, contextPct }) {
    if (await isThreadArchived(from)) {
      await appendBestEffort({
        type: "post",
        request_id: requestId,
        kind: "request",
        side: "sender",
        channel_id: from.conversation_id,
        skipped: "thread_archived",
      });
      return;
    }
    const header = formatRecordHeader({
      kind: "request",
      direction: "to",
      label: formatConversationLabel(to),
      requestId,
      notDeliveredCode: code,
    });
    try {
      const posted = await postRecord(context, {
        mode: "webhook",
        route: senderRoute,
        header,
        text,
        contextPct,
      });
      await appendBestEffort({
        type: "post",
        request_id: requestId,
        kind: "request",
        side: "sender",
        channel_id: posted.channel_id,
        message_id: posted.message_id,
        message_ids: posted.message_ids,
      });
      await markPost(posted.channel_id, posted.message_id, MARK_FAILED, requestId);
    } catch (error) {
      if (error.firstMessageId) {
        await markPost(from.conversation_id, error.firstMessageId, MARK_FAILED, requestId);
      }
      await appendBestEffort({
        type: "post",
        request_id: requestId,
        kind: "request",
        side: "sender",
        channel_id: from.conversation_id,
        error: errorSummary(error),
      });
      log?.(`agent_message_post_failed id=${requestId} kind=request side=sender code=${code} error=${error.message}`);
    }
  }

  async function request(ctx, args) {
    if (!isNonEmptyString(args.target)) throw new OpError("invalid_args", "target is required");
    if (!isNonEmptyString(args.text)) throw new OpError("invalid_args", "text is required");
    if (!isNonEmptyString(args.idempotency_key)) throw new OpError("invalid_args", "idempotency_key is required");
    if (args.timeout_minutes !== undefined && (!Number.isInteger(args.timeout_minutes) || args.timeout_minutes < 1)) {
      throw new OpError("invalid_args", "timeout_minutes must be a positive integer");
    }
    assertLedgerAvailable();

    const cacheKey = idempotencyKeyFor("agent_request", ctx.session, args.idempotency_key);
    return withIdempotency(cacheKey, async () => {
      const from = await resolveConversation(ctx.session.route);
      const fromLaunch = ctx.session.keyFingerprint;
      const targetName = args.target;
      const senderRoute = ctx.table.projects.get(from.project);
      const resolved = await resolveTarget(ctx, senderRoute, targetName);
      if (!resolved.ok) {
        await recordRefusal({
          op: "agent_request", from, to: resolved.to, target: targetName,
          code: resolved.code, message: resolved.message, fromLaunch, idempotencyKey: args.idempotency_key,
        });
        throw new OpError(resolved.code, resolved.message);
      }

      const { to, targetThread = null, targetListener, archived, peer: isPeer = false } = resolved;
      return withProjectSendLock(from.project, async () => {
        const limits = ctx.table.agentMessageLimits ?? DEFAULT_LIMITS;
        if (args.text.length > limits.max_characters) {
          const message = `text exceeds max_characters limit (${limits.max_characters})`;
          await recordRefusal({
            op: "agent_request", from, to, target: targetName,
            code: "text_too_long", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          throw new OpError("text_too_long", message);
        }

        const checkNow = Date.now();
        if (pruneRate(from.project, checkNow).length >= limits.requests_per_hour) {
          const message = `project ${from.project} exceeded requests_per_hour limit (${limits.requests_per_hour})`;
          await recordRefusal({
            op: "agent_request", from, to, target: targetName,
            code: "request_rate_exceeded", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          throw new OpError("request_rate_exceeded", message);
        }

        if (countOpenRequests(from, checkNow) >= limits.open_requests) {
          const message = `conversation exceeded open_requests limit (${limits.open_requests})`;
          await recordRefusal({
            op: "agent_request", from, to, target: targetName,
            code: "open_requests_exceeded", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          throw new OpError("open_requests_exceeded", message);
        }

        const depth = nextDepth(from, checkNow);
        if (depth > limits.depth) {
          const message = `request depth ${depth} exceeds depth limit (${limits.depth})`;
          await recordRefusal({
            op: "agent_request", from, to, target: targetName,
            code: "depth_exceeded", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          throw new OpError("depth_exceeded", message);
        }

        if (!isPeer && (archived || !isCapableListener(targetListener))) {
          const code = archived ? "target_closed" : "target_offline";
          const requestId = mintId("req");
          const message = archived
            ? `${formatConversationLabel(to)} is archived`
            : `${formatConversationLabel(to)} has no live agent_messages listener`;
          await recordRefusal({
            op: "agent_request", from, to, target: targetName, requestId,
            code, message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          recordRate(from.project, Date.now());
          const sessionRoute = ctx.session.route;
          withDeadline(null, () => publishUndelivered({
            requestId, from, to, text: args.text, code,
            senderRoute: sessionRoute, contextPct: args.context_pct,
          })).catch(error => log?.(`agent_message_undelivered_failed id=${requestId} error=${error.message}`));
          throw new OpError(code, message);
        }

        const requestId = mintId("req");
        const now = Date.now();
        const ts = new Date(now).toISOString();
        const timeoutMinutes = args.timeout_minutes === undefined
          ? DEFAULT_TIMEOUT_MINUTES
          : Math.min(args.timeout_minutes, MAX_TIMEOUT_MINUTES);
        const expiresAtMs = now + timeoutMinutes * minuteMs();
        const expiresAt = new Date(expiresAtMs).toISOString();
        const requestText = isPeer ? args.text.trim() : args.text;
        const toLaunch = isPeer ? null : targetListener.keyFingerprint;
        const targetProjectRoute = isPeer ? null : ctx.table.projects.get(to.project);
        const requestDeliveryId = isPeer ? null : mintId("del");
        const fromMachine = isPeer ? ctx.table.machineLabel : null;
        const peerChannelId = isPeer ? ctx.table.peerChannelId : null;
        const contextPct = normalizeContextPct(args.context_pct);

        await ledger.append({
          type: "request",
          at: ts,
          request_id: requestId,
          ...(requestDeliveryId ? { delivery_id: requestDeliveryId } : {}),
          from,
          to,
          from_channel_id: senderRoute.channel_id,
          ...(targetProjectRoute ? { to_channel_id: targetProjectRoute.channel_id } : {}),
          from_launch: fromLaunch,
          ...(toLaunch ? { to_launch: toLaunch } : {}),
          ...(isPeer ? { from_machine: fromMachine, peer_channel_id: peerChannelId, timeout_minutes: timeoutMinutes } : {}),
          text: requestText,
          depth,
          expires_at: expiresAt,
          idempotency_key: args.idempotency_key,
          ...(contextPct !== undefined ? { context_pct: contextPct } : {}),
        });
        recordRate(from.project, now);

        let resolvePeerPart1 = null;
        const peerPart1Ready = isPeer
          ? new Promise(resolve => { resolvePeerPart1 = resolve; })
          : null;

        const exchange = {
          request_id: requestId,
          request_delivery_id: requestDeliveryId,
          context_pct: contextPct,
          state: "open",
          from,
          to,
          from_channel_id: senderRoute.channel_id,
          to_channel_id: targetProjectRoute?.channel_id ?? null,
          from_launch: fromLaunch,
          to_launch: toLaunch,
          from_machine: fromMachine,
          peer_channel_id: peerChannelId,
          target_thread: targetThread,
          timeout_minutes: timeoutMinutes,
          peer_expiry_fixed: false,
          peer_post_parts: [],
          peer_post_done: false,
          peer_part1_ready: peerPart1Ready,
          resolve_peer_part1: resolvePeerPart1,
          peer_state: isPeer ? "not seen" : null,
          text: requestText,
          ts,
          depth,
          expires_at: expiresAt,
          expires_at_ms: expiresAtMs,
          sender_post: null,
          sender_post_chunks: [],
          sender_post_done: false,
          receiver_post: null,
          receiver_post_chunks: [],
          receiver_post_done: false,
          reply_info: null,
          reply_delivery_id: null,
          reply_sender_post: null,
          reply_sender_post_chunks: [],
          reply_sender_post_done: false,
          reply_receiver_post: null,
          reply_receiver_post_chunks: [],
          reply_receiver_post_done: false,
          expired_delivery_id: null,
          expired_reason: null,
          expired_at_ms: null,
          pending_fail_reason: null,
          fail_reason: null,
          fail_code: null,
          fail_delivery_id: null,
          fail_at_ms: null,
          marks: new Set(),
          postReady: null,
          timer: null,
          fail_timer: null,
          lock: null,
        };
        exchanges.set(requestId, exchange);

        const guildId = ctx.table.guildId;
        const sessionRoute = ctx.session.route;
        exchange.postReady = withDeadline(null, () => publishRequest(exchange, {
          guildId,
          senderRoute: sessionRoute,
          contextPct: args.context_pct,
          targetSide: isPeer ? peerRequestTargetSide : localRequestTargetSide,
        })).catch(error => log?.(`agent_message_publish_failed id=${requestId} error=${error.message}`))
          .finally(() => { exchange.resolve_peer_part1?.(); });
        scheduleExpiry(exchange);

        log?.(`agent_request id=${requestId} from=${from.project} to=${isPeer ? `${to.machine}:${to.project}` : to.project}`);
        return { request_id: requestId, expires_at: expiresAt, depth };
      });
    });
  }

  async function reply(ctx, args) {
    if (!isNonEmptyString(args.request_id)) throw new OpError("invalid_args", "request_id is required");
    if (!isNonEmptyString(args.text)) throw new OpError("invalid_args", "text is required");
    if (!isNonEmptyString(args.idempotency_key)) throw new OpError("invalid_args", "idempotency_key is required");
    assertLedgerAvailable();

    const cacheKey = idempotencyKeyFor("agent_reply", ctx.session, args.idempotency_key);
    return withIdempotency(cacheKey, async () => {
      const from = await resolveConversation(ctx.session.route);
      const fromLaunch = ctx.session.keyFingerprint;
      const exchange = exchanges.get(args.request_id);
      if (!exchange || !isAddressedToCaller(exchange, from)) {
        const message = `unknown request: ${args.request_id}`;
        await recordRefusal({
          op: "agent_reply", from, to: null, requestId: args.request_id,
          code: "unknown_request", message, fromLaunch, idempotencyKey: args.idempotency_key,
        });
        throw new OpError("unknown_request", message);
      }

      await waitForPostReady(exchange, recoveryReadyWaitMs());
      await waitForReplyReady(exchange, recoveryReadyWaitMs());
      const settledAfterRecovery = lookupIdempotency(cacheKey, Date.now());
      if (settledAfterRecovery) return replayIdempotency(settledAfterRecovery);
      return withExchangeLock(exchange, async () => {
        const settledInLock = lookupIdempotency(cacheKey, Date.now());
        if (settledInLock) return replayIdempotency(settledInLock);
        if (
          exchange.state === "replied"
          && exchange.from?.machine
          && exchange.reply_info
          && sameConversation(exchange.reply_info.from, from)
          && exchange.reply_info.from_launch === fromLaunch
          && exchange.reply_info.idempotency_key === args.idempotency_key
          && Date.now() - (exchange.reply_info.at_ms ?? Date.parse(exchange.reply_info.ts)) < IDEMPOTENCY_TTL_MS
        ) {
          const replierRoute = routeForConversation(ctx.table, exchange.reply_info.from, exchange.to_channel_id)
            ?? ctx.session.route;
          const outcome = await finishOutboundPeerReply(exchange, {
            table: ctx.table,
            guildId: ctx.table.guildId,
            replierRoute,
            from: exchange.reply_info.from,
            replyText: exchange.reply_info.text,
            ts: exchange.reply_info.ts,
            contextPct: exchange.reply_info.contextPct,
            fromLaunch,
            idempotencyKey: args.idempotency_key,
          });
          if (!outcome.ok) {
            throw new OpError(outcome.code ?? "request_failed", outcome.message ?? `request ${args.request_id} failed`);
          }
          return outcome.result;
        }
        if (exchange.state === "open" && exchange.pending_fail_reason) {
          const reason = exchange.pending_fail_reason;
          try {
            await transitionToFailed(exchange, reason);
          } catch (error) {
            if (!closed && exchange.state === "open" && ledger.error() === null) {
              scheduleFailRetry(exchange, reason);
            }
            throw error;
          }
          withDeadline(null, () => notifyFailed(exchange, reason))
            .catch(error => log?.(`agent_message_fail_notify_failed id=${exchange.request_id} error=${error.message}`));
        }
        if (exchange.state === "open" && !exchange.from?.machine && Date.now() >= exchange.expires_at_ms) {
          await transitionToExpired(exchange);
          withDeadline(null, () => notifyExpired(exchange))
            .catch(error => log?.(`agent_message_expire_notify_failed id=${exchange.request_id} error=${error.message}`));
        }
        if (exchange.state === "expired") {
          const message = `request ${args.request_id} has expired`;
          await recordRefusal({
            op: "agent_reply", from, to: exchange.from, requestId: args.request_id,
            code: "request_expired", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          throw new OpError("request_expired", message);
        }
        if (exchange.state === "replied") {
          const message = `request ${args.request_id} has already been replied to`;
          await recordRefusal({
            op: "agent_reply", from, to: exchange.from, requestId: args.request_id,
            code: "already_replied", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          throw new OpError("already_replied", message);
        }
        if (exchange.state === "failed") {
          const message = `request ${args.request_id} failed`;
          await recordRefusal({
            op: "agent_reply", from, to: exchange.from, requestId: args.request_id,
            code: "request_failed", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          throw new OpError("request_failed", message);
        }
        const routeMismatch = checkOpenExchangeRoutes(ctx.table, exchange, from);
        if (routeMismatch) {
          try {
            await transitionToFailed(exchange, routeMismatch);
          } catch (error) {
            if (!closed && exchange.state === "open" && !exchange.timer && ledger.error() === null) {
              scheduleExpiry(exchange, Date.now() >= exchange.expires_at_ms ? expiryRetryDelayMs() : null);
            }
            throw error;
          }
          const message = `request ${args.request_id} failed: ${routeMismatch}`;
          await recordRefusal({
            op: "agent_reply", from, to: exchange.from, requestId: args.request_id,
            code: "request_failed", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          withDeadline(null, () => notifyFailed(exchange, routeMismatch))
            .catch(error => log?.(`agent_message_fail_notify_failed id=${exchange.request_id} error=${error.message}`));
          throw new OpError("request_failed", message);
        }

        const limits = ctx.table.agentMessageLimits ?? DEFAULT_LIMITS;
        if (args.text.length > limits.max_characters) {
          const message = `text exceeds max_characters limit (${limits.max_characters})`;
          await recordRefusal({
            op: "agent_reply", from, to: exchange.from, requestId: args.request_id,
            code: "text_too_long", message, fromLaunch, idempotencyKey: args.idempotency_key,
          });
          throw new OpError("text_too_long", message);
        }

        const isInboundPeer = Boolean(exchange.from?.machine);
        const ts = new Date().toISOString();
        const contextPct = normalizeContextPct(args.context_pct);
        const guildId = ctx.table.guildId;
        const replierRoute = ctx.session.route;

        if (isInboundPeer) {
          const replyText = args.text.trim();
          await ledger.append({
            type: "reply",
            at: ts,
            request_id: exchange.request_id,
            from,
            to: exchange.from,
            from_launch: fromLaunch,
            text: replyText,
            idempotency_key: args.idempotency_key,
            delivered_to_live_session: null,
            ...(contextPct !== undefined ? { context_pct: contextPct } : {}),
          });

          clearExpiry(exchange);
          exchange.reply_info = {
            from,
            text: replyText,
            ts,
            contextPct,
            from_launch: fromLaunch,
            idempotency_key: args.idempotency_key,
          };

          const outcome = await finishOutboundPeerReply(exchange, {
            table: ctx.table,
            guildId,
            replierRoute,
            from,
            replyText,
            ts,
            contextPct: args.context_pct,
            fromLaunch,
            idempotencyKey: args.idempotency_key,
          });
          if (!outcome.ok) {
            throw new OpError(outcome.code ?? "request_failed", outcome.message ?? `request ${args.request_id} failed`);
          }
          return outcome.result;
        }

        const senderListener = findListener(exchange.from);
        const deliveredToLive = Boolean(
          isCapableListener(senderListener) && senderListener.keyFingerprint === exchange.from_launch,
        );
        const replyDeliveryId = mintId("del");

        await ledger.append({
          type: "reply",
          at: ts,
          request_id: exchange.request_id,
          delivery_id: replyDeliveryId,
          from,
          to: exchange.from,
          from_launch: fromLaunch,
          text: args.text,
          idempotency_key: args.idempotency_key,
          delivered_to_live_session: deliveredToLive,
          ...(contextPct !== undefined ? { context_pct: contextPct } : {}),
        });

        clearExpiry(exchange);
        exchange.state = "replied";
        exchange.reply_delivery_id = replyDeliveryId;
        exchange.reply_info = { from, text: args.text, ts, contextPct };
        withDeadline(null, () => publishReply(exchange, {
          guildId, replierRoute, from, text: args.text, contextPct: args.context_pct, ts,
        })).catch(error => log?.(`agent_message_reply_publish_failed id=${exchange.request_id} error=${error.message}`));

        log?.(`agent_reply id=${exchange.request_id} from=${from.project} to=${exchange.from.project} live=${deliveredToLive}`);
        return { request_id: exchange.request_id, delivered_to_live_session: deliveredToLive };
      });
    });
  }

  async function ack(ctx, args) {
    if (!isNonEmptyString(args.delivery_id)) throw new OpError("invalid_args", "delivery_id is required");
    const delivery = deliveries.get(args.delivery_id);
    const acting = conversationOf(ctx.session.route);
    if (
      !delivery
      || !isCapableListener(ctx.session)
      || !sameConversation(delivery.to, acting)
      || ctx.session.keyFingerprint !== delivery.to_launch
    ) {
      throw new OpError("forbidden", "delivery is not addressed to this listener");
    }
    const previous = delivery.ackLock ?? Promise.resolve();
    let release;
    delivery.ackLock = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      if (!delivery.acked) {
        await ledger.append({
          type: "ack",
          delivery_id: delivery.delivery_id,
          request_id: delivery.request_id,
          by: acting,
          by_launch: ctx.session.keyFingerprint,
        });
        delivery.acked = true;
      }
      return {};
    } finally {
      release();
    }
  }

  async function targets(ctx) {
    const senderRoute = ctx.table.projects.get(ctx.session.route.project);
    if (!senderRoute || senderRoute.remote) return { targets: [] };
    const ownBotId = ctx.bot?.id ?? ctx.discord?.client?.user?.id ?? null;
    const list = [];
    for (const targetName of senderRoute.agent_message_targets) {
      if (targetName === "root") continue;
      if (targetName.includes(":")) {
        const pair = parsePeerPair(targetName);
        if (!pair) continue;
        if (pair.label === ctx.table.machineLabel) continue;
        const peer = ctx.table.peers?.get(pair.label);
        if (!peer || !ctx.table.peerChannelId) continue;
        if (ownBotId && peer.bot_user_id === ownBotId) continue;
        list.push({
          project: `${pair.label}:${pair.project}`,
          peer: true,
          machine: pair.label,
        });
        continue;
      }
      const targetRoute = ctx.table.projects.get(targetName);
      if (!targetRoute || targetRoute.remote) continue;
      const channelListener = findListener({ project: targetRoute.project, conversation_id: targetRoute.channel_id });
      const threads = [];
      for (const connection of listThreadListeners(targetRoute.project)) {
        if (!isCapableListener(connection)) continue;
        const threadId = connection.route.thread_id;
        const channel = await fetchChannel(threadId);
        threads.push({ id: threadId, name: channelName(channel) });
      }
      list.push({
        project: targetRoute.project,
        channel_live: isCapableListener(channelListener),
        threads,
      });
    }
    return { targets: list };
  }

  async function load() {
    const readResult = await ledger.read();
    if (!readResult.ok) {
      log?.(`agent_message_ledger_unavailable error=${readResult.error}`);
      return;
    }
    if (readResult.tornFinalLine) {
      log?.("agent_message_ledger_torn_final_line ignored");
    }

    const now = Date.now();
    const rateCutoff = now - rateWindowMs();
    const retentionCutoff = now - retentionMs();
    const table = getTable?.() ?? null;
    const exchangeLastAtMs = new Map();
    const ackedDeliveryIds = new Set();
    const inboundPeerRefusals = [];

    const addRateTimestamp = (project, atMs) => {
      if (atMs <= rateCutoff) return;
      const list = rateTimestamps.get(project) ?? [];
      list.push(atMs);
      rateTimestamps.set(project, list);
    };

    for (const record of readResult.records) {
      const atMs = Date.parse(record.at);
      if (record.request_id && record.type !== "refusal") {
        exchangeLastAtMs.set(record.request_id, Math.max(exchangeLastAtMs.get(record.request_id) ?? 0, atMs));
      }
      switch (record.type) {
        case "request": {
          const isOutboundPeer = Boolean(record.to?.machine);
          const fromChannelId = record.from_channel_id
            ?? (record.from.thread_id
              ? (table?.projects.get(record.from.project)?.channel_id ?? null)
              : record.from.conversation_id);
          const toChannelId = isOutboundPeer
            ? null
            : (record.to_channel_id
              ?? (record.to.thread_id
                ? (table?.projects.get(record.to.project)?.channel_id ?? null)
                : record.to.conversation_id));
          exchanges.set(record.request_id, {
            request_id: record.request_id,
            request_delivery_id: record.delivery_id ?? null,
            context_pct: record.context_pct,
            state: "open",
            from: record.from,
            to: record.to,
            from_channel_id: fromChannelId,
            to_channel_id: toChannelId,
            from_launch: record.from_launch ?? null,
            to_launch: record.to_launch ?? null,
            from_machine: record.from_machine ?? (isOutboundPeer ? (table?.machineLabel ?? null) : null),
            to_machine: record.from?.machine ? (table?.machineLabel ?? null) : null,
            peer_channel_id: record.peer_channel_id ?? null,
            peer_message_id: record.peer_message_id ?? null,
            peer_extra_part1_ids: new Set(),
            peer_part1_timestamp: record.peer_part1_timestamp ?? null,
            sender_post_ref: record.sender_post ?? null,
            target_thread: record.target_thread ?? record.to?.thread ?? null,
            timeout_minutes: record.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES,
            peer_expiry_fixed: Boolean(record.from?.machine),
            peer_post_parts: [],
            peer_post_done: false,
            peer_part1_ready: null,
            resolve_peer_part1: null,
            peer_reply_post_parts: [],
            peer_reply_post_done: false,
            peer_reply_channel_id: null,
            peer_reply_message_id: null,
            peer_reply_request_post: null,
            peer_reply_post: null,
            reply_recover_deliver: true,
            peer_state: isOutboundPeer ? "not seen" : null,
            text: record.text,
            ts: record.at,
            depth: record.depth,
            expires_at: record.expires_at,
            expires_at_ms: Date.parse(record.expires_at),
            sender_post: null,
            sender_post_chunks: [],
            sender_post_done: false,
            sender_post_linked_url: null,
            receiver_post: null,
            receiver_post_chunks: [],
            receiver_post_done: false,
            reply_info: null,
            reply_delivery_id: null,
            reply_sender_post: null,
            reply_sender_post_chunks: [],
            reply_sender_post_done: false,
            reply_sender_post_linked_url: null,
            reply_receiver_post: null,
            reply_receiver_post_chunks: [],
            reply_receiver_post_done: false,
            expired_delivery_id: null,
            expired_reason: null,
            expired_at_ms: null,
            pending_fail_reason: null,
            fail_reason: null,
            fail_code: null,
            fail_delivery_id: null,
            fail_at_ms: null,
            marks: new Set(),
            postReady: Promise.resolve(),
            replyReady: null,
            timer: null,
            fail_timer: null,
            lock: null,
          });
          if (record.from?.machine) {
            recordSeenPeer({
              fromMachine: record.from.machine,
              requestId: record.request_id,
              messageIds: Array.isArray(record.peer_part_message_ids)
                ? record.peer_part_message_ids
                : (record.peer_message_id ? [record.peer_message_id] : []),
              outcome: "taken",
            });
          } else {
            addRateTimestamp(record.from.project, atMs);
            if (now - atMs < IDEMPOTENCY_TTL_MS && record.from_launch) {
              const cacheKey = idempotencyKeyFromParts(
                "agent_request", record.from.project, record.from.conversation_id, record.from_launch, record.idempotency_key,
              );
              storeIdempotency(cacheKey, {
                at_ms: atMs,
                ok: true,
                result: {
                  request_id: record.request_id,
                  expires_at: record.expires_at,
                  depth: record.depth,
                },
              });
            }
          }
          break;
        }
        case "peer_post_part": {
          const exchange = exchanges.get(record.request_id);
          if (exchange && record.kind === "request") {
            exchange.peer_post_parts[record.part_index] = {
              message_id: record.message_id,
              timestamp: record.discord_timestamp ?? null,
            };
            let complete = record.part_count > 0;
            for (let i = 0; i < record.part_count; i += 1) {
              if (!exchange.peer_post_parts[i]?.message_id) {
                complete = false;
                break;
              }
            }
            if (complete) exchange.peer_post_done = true;
          } else if (exchange && record.kind === "reply") {
            exchange.peer_reply_post_parts[record.part_index] = {
              message_id: record.message_id,
              timestamp: record.discord_timestamp ?? null,
            };
            let complete = record.part_count > 0;
            for (let i = 0; i < record.part_count; i += 1) {
              if (!exchange.peer_reply_post_parts[i]?.message_id) {
                complete = false;
                break;
              }
            }
            if (complete) exchange.peer_reply_post_done = true;
          }
          break;
        }
        case "peer_expiry": {
          const exchange = exchanges.get(record.request_id);
          if (exchange) {
            exchange.peer_expiry_fixed = true;
            exchange.expires_at = record.expires_at;
            exchange.expires_at_ms = Date.parse(record.expires_at);
          }
          break;
        }
        case "post_chunk": {
          const exchange = exchanges.get(record.request_id);
          const slot = exchange ? postSlot(exchange, record.kind, record.side) : null;
          if (slot) {
            slot.getChunks()[record.chunk_index] = record.message_id;
            if (record.chunk_index === 0) {
              slot.setFirst({ channel_id: record.channel_id, message_id: record.message_id });
            }
          }
          break;
        }
        case "post": {
          const exchange = exchanges.get(record.request_id);
          const slot = exchange ? postSlot(exchange, record.kind, record.side) : null;
          if (slot) {
            const postRef = record.message_id ? { channel_id: record.channel_id, message_id: record.message_id } : null;
            const isComplete = Boolean(postRef && !record.error && !record.skipped);
            if (postRef) slot.setPost(postRef);
            if (Array.isArray(record.message_ids)) slot.setChunks([...record.message_ids]);
            if (record.kind === "reply" || isComplete) slot.setDone(true);
            if (typeof record.linked_url === "string" && record.linked_url) slot.setLinkedUrl?.(record.linked_url);
          }
          break;
        }
        case "mark": {
          const exchange = exchanges.get(record.request_id);
          if (exchange) {
            const key = record.kind === "reply" ? `reply:${record.side}:${record.emoji}` : `${record.side}:${record.emoji}`;
            exchange.marks.add(key);
          }
          break;
        }
        case "peer_mark": {
          const exchange = exchanges.get(record.request_id);
          if (record.direction === "placed") {
            placedPeerMarks.add(`${record.channel_id}:${record.message_id}:${normalizeEmoji(record.emoji)}`);
            if (exchange) {
              exchange.marks.add(`peer:${record.emoji}`);
              if (
                exchange.from?.machine
                && record.channel_id === exchange.peer_channel_id
                && record.message_id
                && record.message_id !== exchange.peer_message_id
                && normalizeEmoji(record.emoji) === normalizeEmoji(PEER_MARK_TAKEN)
              ) {
                exchange.peer_extra_part1_ids?.add(record.message_id);
                seenPeerMessageIds.add(record.message_id);
              }
            }
          } else if (record.direction === "received" && exchange) {
            if (record.code) {
              exchange.received_peer_refusal = { code: record.code };
              if (exchange.to?.machine) exchange.peer_state = record.code;
            } else if (normalizeEmoji(record.emoji) === normalizeEmoji(PEER_MARK_TAKEN)) {
              if (exchange.peer_state === "not seen") exchange.peer_state = "received";
            }
          }
          break;
        }
        case "delivery": {
          const {
            v: _v, at: _at, type: _type,
            delivery_id: deliveryId, kind, request_id: requestId, to, to_launch: toLaunch,
            ...payload
          } = record;
          deliveries.set(deliveryId, {
            delivery_id: deliveryId,
            kind,
            request_id: requestId,
            to,
            to_launch: toLaunch,
            event: {
              event: "agent_message",
              delivery_id: deliveryId,
              kind,
              request_id: requestId,
              ...payload,
            },
            acked: false,
          });
          break;
        }
        case "ack": {
          ackedDeliveryIds.add(record.delivery_id);
          const delivery = deliveries.get(record.delivery_id);
          if (delivery) delivery.acked = true;
          break;
        }
        case "reply": {
          const exchange = exchanges.get(record.request_id);
          if (exchange) {
            exchange.state = "replied";
            if (exchange.peer_state === "not seen") exchange.peer_state = "received";
            exchange.reply_delivery_id = record.delivery_id ?? null;
            exchange.reply_info = {
              from: record.from,
              text: record.text,
              ts: record.at,
              contextPct: record.context_pct,
              from_launch: record.from_launch ?? null,
              idempotency_key: record.idempotency_key ?? null,
              at_ms: atMs,
            };
          }
          if (record.from?.machine) {
            if (exchange) {
              exchange.peer_reply_channel_id = record.peer_channel_id ?? exchange.peer_channel_id ?? null;
              exchange.peer_reply_message_id = record.peer_message_id ?? null;
              exchange.peer_reply_request_post = record.request_post ?? null;
              exchange.peer_reply_post = record.reply_post ?? null;
            }
            recordSeenPeerReply({
              fromMachine: record.from.machine,
              requestId: record.request_id,
              messageIds: Array.isArray(record.peer_part_message_ids)
                ? record.peer_part_message_ids
                : (record.peer_message_id ? [record.peer_message_id] : []),
            });
          } else if (!record.to?.machine && now - atMs < IDEMPOTENCY_TTL_MS && record.from_launch) {
            const cacheKey = idempotencyKeyFromParts(
              "agent_reply", record.from.project, record.from.conversation_id, record.from_launch, record.idempotency_key,
            );
            storeIdempotency(cacheKey, {
              at_ms: atMs,
              ok: true,
              result: {
                request_id: record.request_id,
                delivered_to_live_session: Boolean(record.delivered_to_live_session),
              },
            });
          }
          break;
        }
        case "expired": {
          const exchange = exchanges.get(record.request_id);
          if (exchange) {
            exchange.state = "expired";
            exchange.expired_reason = record.reason ?? null;
            exchange.expired_delivery_id = record.delivery_id ?? null;
            exchange.expired_at_ms = atMs;
          }
          break;
        }
        case "failed": {
          const exchange = exchanges.get(record.request_id);
          if (exchange) {
            exchange.state = "failed";
            exchange.fail_reason = record.reason ?? null;
            exchange.fail_code = record.code ?? null;
            if (record.code && exchange.to?.machine) exchange.peer_state = record.code;
            exchange.fail_delivery_id = record.delivery_id ?? null;
            exchange.fail_at_ms = atMs;
          }
          break;
        }
        case "refusal": {
          if (atMs >= retentionCutoff) pushRecentRefusal(record);
          if (record.from?.machine) {
            recordSeenPeer({
              fromMachine: record.from.machine,
              requestId: record.request_id,
              messageIds: record.peer_message_id ? [record.peer_message_id] : [],
              ...(atMs >= retentionCutoff && record.request_id && !exchanges.has(record.request_id)
                ? { outcome: "refused", code: record.code }
                : {}),
            });
            if (atMs >= retentionCutoff && record.peer_channel_id && record.peer_message_id) {
              inboundPeerRefusals.push({
                requestId: record.request_id ?? null,
                channelId: record.peer_channel_id,
                messageId: record.peer_message_id,
                code: record.code,
              });
            }
            break;
          }
          if (record.op === "agent_request" && (record.code === "target_offline" || record.code === "target_closed")) {
            addRateTimestamp(record.from.project, atMs);
          }
          if (now - atMs < IDEMPOTENCY_TTL_MS && record.code !== "ledger_unavailable" && record.code !== "invalid_args") {
            const cacheKey = idempotencyKeyFromParts(
              record.op, record.from.project, record.from.conversation_id, record.from_launch, record.idempotency_key,
            );
            storeIdempotency(cacheKey, {
              at_ms: atMs,
              ok: false,
              code: record.code,
              message: record.message,
            });
          }
          break;
        }
      }
    }

    const deliveryAtMs = new Map();
    for (const record of readResult.records) {
      if (record.type === "delivery") {
        deliveryAtMs.set(record.delivery_id, Date.parse(record.at));
      }
    }

    const isPendingKept = (delivery) => {
      if (delivery.acked) return false;
      if (exchanges.get(delivery.request_id)?.state === "open") return true;
      return (deliveryAtMs.get(delivery.delivery_id) ?? 0) >= retentionCutoff;
    };

    const pendingRequestIds = new Set();
    for (const delivery of deliveries.values()) {
      if (isPendingKept(delivery)) pendingRequestIds.add(delivery.request_id);
    }

    const keptExchangeIds = new Set();
    for (const [requestId, exchange] of exchanges) {
      const lastAtMs = exchangeLastAtMs.get(requestId) ?? 0;
      if (exchange.state === "open" || pendingRequestIds.has(requestId) || lastAtMs >= retentionCutoff) {
        keptExchangeIds.add(requestId);
      }
    }

    const keptRecords = readResult.records.filter(record => {
      if (record.type === "refusal") return Date.parse(record.at) >= retentionCutoff;
      if (record.type === "delivery") {
        const delivery = deliveries.get(record.delivery_id);
        if (!delivery) return false;
        if (!delivery.acked) return isPendingKept(delivery);
        return exchanges.has(record.request_id) && keptExchangeIds.has(record.request_id);
      }
      if (exchanges.has(record.request_id)) return keptExchangeIds.has(record.request_id);
      if (record.type === "post" || record.type === "post_chunk" || record.type === "peer_mark") {
        return Date.parse(record.at) >= retentionCutoff;
      }
      return false;
    });

    for (const requestId of [...exchanges.keys()]) {
      if (!keptExchangeIds.has(requestId)) exchanges.delete(requestId);
    }
    const droppedDeliveryIds = new Set();
    for (const [deliveryId, delivery] of [...deliveries.entries()]) {
      const keep = delivery.acked ? keptExchangeIds.has(delivery.request_id) : isPendingKept(delivery);
      if (!keep) {
        deliveries.delete(deliveryId);
        if (!delivery.acked) droppedDeliveryIds.add(deliveryId);
      }
    }

    if (readResult.exists) {
      const compacted = await ledger.compact(keptRecords);
      if (!compacted.ok) {
        exchanges.clear();
        deliveries.clear();
        rateTimestamps.clear();
        idempotencyCache.clear();
        recentRefusals.length = 0;
        log?.(`agent_message_ledger_unavailable error=${compacted.error}`);
        return;
      }
    }

    const startNow = Date.now();
    for (const exchange of exchanges.values()) {
      const lastPeerReplyPart = exchange.peer_reply_post_parts.length > 0
        ? exchange.peer_reply_post_parts[exchange.peer_reply_post_parts.length - 1]
        : null;
      const lastPeerReplyTsMs = lastPeerReplyPart?.timestamp ? Date.parse(lastPeerReplyPart.timestamp) : NaN;
      const outboundPeerReplySettledInTime = Boolean(
        exchange.state === "replied"
        && exchange.from?.machine
        && exchange.peer_reply_post_done
        && Number.isFinite(lastPeerReplyTsMs)
        && lastPeerReplyTsMs <= exchange.expires_at_ms,
      );
      if (
        outboundPeerReplySettledInTime
        && exchange.reply_info?.from_launch
        && exchange.reply_info?.idempotency_key
        && now - (exchange.reply_info.at_ms ?? 0) < IDEMPOTENCY_TTL_MS
      ) {
        const cacheKey = idempotencyKeyFromParts(
          "agent_reply",
          exchange.reply_info.from.project,
          exchange.reply_info.from.conversation_id,
          exchange.reply_info.from_launch,
          exchange.reply_info.idempotency_key,
        );
        if (!lookupIdempotency(cacheKey, now)) {
          storeIdempotency(cacheKey, {
            at_ms: exchange.reply_info.at_ms,
            ok: true,
            result: peerReplyResult(exchange.request_id, exchange.from.machine),
          });
        }
      }

      const needsOutboundPeerRequestRecovery = Boolean(
        exchange.to?.machine
        && exchange.state === "open"
        && (
          !exchange.sender_post_done
          || !exchange.peer_post_done
          || !exchange.peer_expiry_fixed
          || (Boolean(exchange.sender_post) && !exchange.sender_post_linked_url)
        ),
      );
      const needsInboundPeerMark = Boolean(
        exchange.from?.machine
        && exchange.state === "open"
        && exchange.peer_channel_id
        && exchange.peer_message_id
        && !exchange.marks.has(`peer:${PEER_MARK_TAKEN}`),
      );
      const needsOutboundPeerReplyRecovery = Boolean(
        exchange.state === "replied"
        && exchange.from?.machine
        && exchange.reply_info
        && Date.parse(exchange.reply_info.ts) >= retentionCutoff
        && (
          !exchange.reply_sender_post_done
          || !outboundPeerReplySettledInTime
          || (Boolean(exchange.reply_sender_post) && !exchange.reply_sender_post_linked_url)
          || (Boolean(exchange.receiver_post) && !exchange.marks.has(`receiver:${MARK_REPLIED}`))
        ),
      );
      const replyDeliveryPending = Boolean(
        exchange.reply_delivery_id
        && !deliveries.has(exchange.reply_delivery_id)
        && !ackedDeliveryIds.has(exchange.reply_delivery_id)
        && !droppedDeliveryIds.has(exchange.reply_delivery_id),
      );
      const peerReplyChannelId = exchange.peer_reply_channel_id ?? exchange.peer_channel_id;
      const expectedRepointUrl = exchange.peer_reply_request_post?.channel_id
        && exchange.peer_reply_request_post?.message_id
        && table?.guildId
        ? messageLink(table.guildId, exchange.peer_reply_request_post.channel_id, exchange.peer_reply_request_post.message_id)
        : null;
      const needsInboundPeerReplyRecovery = Boolean(
        exchange.state === "replied"
        && exchange.to?.machine
        && exchange.reply_info?.from?.machine
        && Date.parse(exchange.reply_info.ts) >= retentionCutoff
        && (
          (Boolean(peerReplyChannelId && exchange.peer_reply_message_id)
            && !placedPeerMarks.has(`${peerReplyChannelId}:${exchange.peer_reply_message_id}:${normalizeEmoji(PEER_MARK_TAKEN)}`))
          || !exchange.reply_receiver_post_done
          || (Boolean(exchange.sender_post) && !exchange.marks.has(`sender:${MARK_REPLIED}`))
          || (Boolean(exchange.sender_post && expectedRepointUrl) && exchange.sender_post_linked_url !== expectedRepointUrl)
          || replyDeliveryPending
        ),
      );
      if (
        exchange.state === "open"
        && exchange.to?.machine
        && exchange.received_peer_refusal?.code
      ) {
        const refusalCode = exchange.received_peer_refusal.code;
        const reason = `peer machine ${exchange.to.machine} refused request (${refusalCode})`;
        withExchangeLock(exchange, async () => {
          if (closed || exchange.state !== "open") return false;
          return transitionToFailed(exchange, reason, { bestEffort: true, code: refusalCode });
        }).then(failed => {
          if (failed && !closed) {
            return recoverFailedNotice(exchange, { deliverNotice: true });
          }
        }).catch(error => log?.(`agent_message_recover_received_refusal_failed id=${exchange.request_id} error=${error.message}`));
      } else if (
        needsOutboundPeerRequestRecovery
        || needsInboundPeerMark
        || (
          exchange.state === "open"
          && exchange.request_delivery_id
          && !deliveries.has(exchange.request_delivery_id)
          && !ackedDeliveryIds.has(exchange.request_delivery_id)
          && !droppedDeliveryIds.has(exchange.request_delivery_id)
        )
      ) {
        exchange.postReady = recoverRequestPublish(exchange)
          .catch(error => log?.(`agent_message_recover_request_failed id=${exchange.request_id} error=${error.message}`));
      } else if (
        needsOutboundPeerReplyRecovery
        || needsInboundPeerReplyRecovery
        || (
          exchange.state === "replied"
          && !exchange.to?.machine
          && !exchange.from?.machine
          && exchange.reply_info
          && Date.parse(exchange.reply_info.ts) >= retentionCutoff
          && replyDeliveryPending
        )
      ) {
        exchange.reply_recover_deliver = replyDeliveryPending;
        exchange.replyReady = recoverReplyPublish(exchange)
          .catch(error => log?.(`agent_message_recover_reply_failed id=${exchange.request_id} error=${error.message}`));
      } else if (
        exchange.state === "failed"
        && (exchange.fail_delivery_id || exchange.from?.machine)
        && (exchange.fail_at_ms ?? 0) >= retentionCutoff
      ) {
        const deliverNotice = Boolean(exchange.fail_delivery_id)
          && !deliveries.has(exchange.fail_delivery_id)
          && !ackedDeliveryIds.has(exchange.fail_delivery_id)
          && !droppedDeliveryIds.has(exchange.fail_delivery_id);
        if (deliverNotice || needsMarks(exchange, MARK_FAILED)) {
          recoverFailedNotice(exchange, { deliverNotice })
            .catch(error => log?.(`agent_message_recover_failed_notice_failed id=${exchange.request_id} error=${error.message}`));
        }
      } else if (
        exchange.state === "expired"
        && (exchange.expired_delivery_id || exchange.from?.machine)
        && (exchange.expired_at_ms ?? 0) >= retentionCutoff
      ) {
        const deliverNotice = Boolean(exchange.expired_delivery_id)
          && !deliveries.has(exchange.expired_delivery_id)
          && !ackedDeliveryIds.has(exchange.expired_delivery_id)
          && !droppedDeliveryIds.has(exchange.expired_delivery_id);
        if (deliverNotice || needsMarks(exchange, MARK_FAILED)) {
          recoverExpiredNotice(exchange, { deliverNotice })
            .catch(error => log?.(`agent_message_recover_expired_notice_failed id=${exchange.request_id} error=${error.message}`));
        }
      }
    }

    const queuedRefusalMarks = new Set();
    for (const refusal of inboundPeerRefusals) {
      const emoji = peerMarkForRefusalCode(refusal.code);
      if (!emoji) continue;
      const markKey = `${refusal.channelId}:${refusal.messageId}:${normalizeEmoji(emoji)}`;
      if (placedPeerMarks.has(markKey) || queuedRefusalMarks.has(markKey)) continue;
      queuedRefusalMarks.add(markKey);
      recoverPeerRefusalMark({ ...refusal, emoji })
        .catch(error => log?.(`agent_message_recover_peer_refusal_mark_failed id=${refusal.requestId ?? "-"} error=${error.message}`));
    }

    for (const exchange of exchanges.values()) {
      if (exchange.state !== "open") continue;
      if (usesDiscordClock(exchange) && context.gatewayReady && !gatewayIsReady) {
        // Wait for gateway ready + startup catch-up before judging Discord-clock expiry.
        continue;
      }
      if (exchange.expires_at_ms <= startNow) {
        expireRequest(exchange).catch(error => log?.(`agent_message_expire_failed id=${exchange.request_id} error=${error.message}`));
      } else {
        scheduleExpiry(exchange);
      }
    }
  }

  function status() {
    const openRequests = [];
    for (const exchange of exchanges.values()) {
      if (exchange.state !== "open") continue;
      openRequests.push({
        request_id: exchange.request_id,
        from: statusConversation(exchange.from),
        to: statusConversation(exchange.to),
        opened_at: exchange.ts,
        expires_at: usesDiscordClock(exchange)
          ? activePeerChannel.toLocalIso(exchange.expires_at_ms)
          : exchange.expires_at,
        depth: exchange.depth,
        ...(exchange.peer_state ? { peer_state: exchange.peer_state } : {}),
      });
    }
    return {
      ledger: ledger.health(),
      open_requests: openRequests,
      recent_refusals: recentRefusals.map(entry => ({
        at: entry.at,
        from: statusConversation(entry.from),
        target: entry.target,
        code: entry.code,
      })),
    };
  }

  function onRoutesRefreshed() {
    if (closed) return;
    const table = getTable?.() ?? null;
    if (!table) return;
    for (const exchange of exchanges.values()) {
      if (exchange.state !== "open" || !exchange.from?.machine) continue;
      const targetRoute = table.projects.get(exchange.to.project);
      let reason = null;
      if (!targetRoute || targetRoute.remote) {
        reason = `target project ${exchange.to.project} is no longer registered`;
      } else if (targetRoute.channel_id !== exchange.to_channel_id) {
        reason = `target project ${exchange.to.project} moved to another channel`;
      }
      if (reason) {
        failRequest(exchange, reason)
          .catch(error => log?.(`peer_request_route_fail_error id=${exchange.request_id} error=${error.message}`));
      }
    }
  }

  function close() {
    closed = true;
    if (ownsPeerChannel) activePeerChannel.close();
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    for (const entry of pendingSettleRequests.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingSettleRequests.clear();
    for (const exchange of exchanges.values()) {
      clearExpiry(exchange);
      clearFailRetry(exchange);
    }
  }

  return {
    load,
    request,
    reply,
    targets,
    ack,
    status,
    onListenerHello,
    onRoutesRefreshed,
    onPeerStartupReady: rescheduleAllDiscordClockExchanges,
    close,
  };
}

module.exports = { CAPABILITY, DEFAULT_TIMEOUT_MINUTES, MAX_TIMEOUT_MINUTES, createAgentMessages };
