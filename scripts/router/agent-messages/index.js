"use strict";

// Agent Message module (ADR 0009): checks Agent Message Grants, routes Agent
// Requests and Agent Replies between capable sessions through the Router, posts
// visible linked records in both conversations, and appends every state change
// to the private ledger before it takes effect.
const { envMs } = require("../deadlines.js");
const { DiscordError, withDeadline } = require("../discord-rest.js");
const { threadRoute } = require("../inbound.js");
const { OpError } = require("../ops/errors.js");
const { parsePeerPair } = require("../registry.js");
const { channelName, isId, mintId } = require("./helpers.js");
const { createAgentMessageLedger } = require("./ledger.js");
const {
  APPROVAL_CUSTOM_ID_PREFIX,
  TOGGLE_CUSTOM_ID_PREFIX,
  buildApprovalCard,
  buildRecordCard,
  formatConversationLabel,
  messageLink,
  parseApprovalCustomId,
  parseToggleCustomId,
  toggleKeyForRequestId,
} = require("./record-format.js");
const {
  editBotCard,
  editInteractionOriginal,
  editWebhookRecord,
  postRecord,
  reactMark,
  respondInteractionDeferUpdate,
  respondInteractionEphemeral,
  respondInteractionUpdate,
  sendInteractionFollowup,
} = require("./records.js");
const {
  PEER_MARK_TAKEN,
  minuteMs,
  normalizeEmoji,
  peerMarkForRefusalCode,
} = require("../peer-channel/index.js");
const {
  createPeerExchanges,
  isPeerInbound,
  isPeerOutbound,
  peerExpiryGuardMs,
  peerReplyResult,
} = require("./peer-exchanges.js");

const CAPABILITY = "agent_messages";
const DEFAULT_TIMEOUT_MINUTES = 30;
const MAX_TIMEOUT_MINUTES = 120;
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
  && [...value].length <= MAX_DISCORD_THREAD_NAME_LENGTH
  && !CONTROL_CHAR_RE.test(value);
const isArchivedThreadError = error => error instanceof DiscordError && error.body?.code === ARCHIVED_THREAD_CODE;
const isSettledMarkError = error => error instanceof DiscordError && (error.status === 404 || error.body?.code === ARCHIVED_THREAD_CODE);

function isProjectPublicThread(channel, projectRoute) {
  return Boolean(
    channel
    && channel.type === PUBLIC_THREAD
    && !FORUM_TYPES.has(channel.parent?.type)
    && String(channel.parentId) === projectRoute.channel_id,
  );
}

function checkLocalGrant(table, senderRoute, targetProjectRoute) {
  if (!senderRoute || senderRoute.remote || !targetProjectRoute || targetProjectRoute.remote) {
    return { granted: false, viaPolicy: false };
  }
  if (senderRoute.agent_message_targets.has(targetProjectRoute.project)) {
    return { granted: true, viaPolicy: false };
  }
  if (table?.agentMessagePolicy?.allow_all_local) {
    return { granted: true, viaPolicy: true };
  }
  return { granted: false, viaPolicy: false };
}

function retentionMs(env = process.env) {
  return LEDGER_RETENTION_MINUTES * minuteMs(env);
}

function expiryRetryDelayMs(env = process.env) {
  return Math.max(25, Math.min(5000, Math.round(minuteMs(env) / 4)));
}

function recoveryReadyWaitMs(env = process.env) {
  const own = envMs("CCDM_ROUTER_AGENT_MESSAGE_READY_WAIT_MS", null, { env, allowZero: true });
  if (own !== null) return own;
  const hello = envMs("CCDM_ROUTER_HELLO_READY_WAIT_MS", null, { env, allowZero: true });
  return hello !== null ? Math.min(hello, DEFAULT_RECOVERY_READY_WAIT_MS) : DEFAULT_RECOVERY_READY_WAIT_MS;
}

function rateWindowMs(env = process.env) {
  return envMs("CCDM_ROUTER_AGENT_MESSAGE_RATE_WINDOW_MS", DEFAULT_RATE_WINDOW_MS, { env });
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

function sameConversation(a, b) {
  return Boolean(
    a && b
    && (a.machine ?? null) === (b.machine ?? null)
    && a.project === b.project
    && a.conversation_id === b.conversation_id,
  );
}

function isAddressedToCaller(exchange, from) {
  if (isPeerOutbound(exchange)) return false;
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
  if (isPeerInbound(exchange)) return null;
  const senderRoute = table.projects.get(exchange.from.project);
  if (!senderRoute || senderRoute.remote) return `sender project ${exchange.from.project} is no longer registered`;
  if (senderRoute.channel_id !== exchange.from_channel_id) {
    return `sender project ${exchange.from.project} moved to another channel`;
  }
  return null;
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

function newExchange(overrides = {}) {
  return {
    request_id: null,
    request_delivery_id: null,
    context_pct: undefined,
    state: "open",
    from: null,
    to: null,
    from_channel_id: null,
    to_channel_id: null,
    from_launch: null,
    to_launch: null,
    from_machine: null,
    to_machine: null,
    peer_channel_id: null,
    peer_message_id: null,
    peer_extra_part1_ids: new Set(),
    peer_part1_timestamp: null,
    sender_post_ref: null,
    target_thread: null,
    timeout_minutes: DEFAULT_TIMEOUT_MINUTES,
    peer_expiry_fixed: false,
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
    peer_state: null,
    text: "",
    ts: null,
    depth: 1,
    expires_at: null,
    expires_at_ms: 0,
    sender_post: null,
    sender_post_chunks: [],
    sender_post_done: false,
    sender_post_linked_url: null,
    sender_post_expanded: false,
    receiver_post: null,
    receiver_post_chunks: [],
    receiver_post_done: false,
    receiver_post_linked_url: null,
    receiver_post_expanded: false,
    reply_info: null,
    reply_delivery_id: null,
    reply_sender_post: null,
    reply_sender_post_chunks: [],
    reply_sender_post_done: false,
    reply_sender_post_linked_url: null,
    reply_sender_post_expanded: false,
    reply_receiver_post: null,
    reply_receiver_post_chunks: [],
    reply_receiver_post_done: false,
    reply_receiver_post_linked_url: null,
    reply_receiver_post_expanded: false,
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
    ...overrides,
  };
}

function createAgentMessages({
  stateDir,
  context,
  getTable,
  peerChannel,
  findListener,
  listThreadListeners = () => [],
  deliver,
  log,
}) {
  const activePeerChannel = peerChannel;
  const ledger = createAgentMessageLedger({ stateDir });
  // request_id -> exchange state
  const exchanges = new Map();
  // request_id -> undelivered sender-side card metadata (retained with ledger)
  const undeliveredCards = new Map();
  // `${requestId}:${kind}:${side}` -> tail promise serializing link edits and toggle clicks
  const cardEditLocks = new Map();
  // conversation_id -> { is_owner, id, name, ts } tracking whether the latest human input was owner vs guest
  const conversationHumanInputs = new Map();
  // request_id -> pending owner approval state for guest-triggered mesh requests
  const pendingApprovals = new Map();
  // request_id -> tail promise serializing approve/deny/expire transitions
  const approvalLocks = new Map();
  // delivery_id -> delivery record
  const deliveries = new Map();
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
  let gatewayIsReady = !context.gatewayReady;
  if (context.gatewayReady) {
    context.gatewayReady.then(() => {
      gatewayIsReady = true;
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

  async function withCardEditLock(key, fn) {
    const previous = cardEditLocks.get(key) ?? Promise.resolve();
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    cardEditLocks.set(key, lock);
    await previous;
    try {
      return await fn();
    } finally {
      if (cardEditLocks.get(key) === lock) cardEditLocks.delete(key);
      release();
    }
  }

  async function withApprovalLock(requestId, fn) {
    const previous = approvalLocks.get(requestId) ?? Promise.resolve();
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    approvalLocks.set(requestId, lock);
    await previous;
    try {
      return await fn();
    } finally {
      if (approvalLocks.get(requestId) === lock) approvalLocks.delete(requestId);
      release();
    }
  }

  function noteConversationHumanInput(conversationId, author, { isMessage = true } = {}) {
    if (!conversationId || !author) return;
    const key = String(conversationId);
    const isOwner = Boolean(author.is_owner);
    // An owner reaction never clears guest taint; only an owner message does.
    if (isOwner && !isMessage) return;
    conversationHumanInputs.set(key, {
      is_owner: isOwner,
      id: author.id ? String(author.id) : null,
      name: author.name ? String(author.name) : null,
      ts: Date.now(),
    });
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
    return isPeerInbound(exchange) || (isPeerOutbound(exchange) && Boolean(exchange.peer_expiry_fixed));
  }

  function exchangeNowMs(exchange) {
    return usesDiscordClock(exchange) ? activePeerChannel.discordNowMs() : Date.now();
  }

  function expiryTargetMs(exchange) {
    if (isPeerOutbound(exchange) && exchange.peer_expiry_fixed) {
      return exchange.expires_at_ms + peerExpiryGuardMs();
    }
    if (isPeerInbound(exchange)) {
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
    for (const approval of pendingApprovals.values()) {
      if (approval.state === "pending" && approval.expires_at_ms > now && sameConversation(approval.from, conversation)) {
        count += 1;
      }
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
      const grant = checkLocalGrant(ctx.table, senderRoute, projectRoute);
      if (!grant.granted) return deny();
      if (!isProjectPublicThread(channel, projectRoute)) return unknown();
      const listener = findListener({ project: projectRoute.project, conversation_id: linkedId, thread_id: linkedId });
      const to = {
        project: projectRoute.project,
        provider: listener?.route.type ?? projectRoute.type,
        conversation_id: linkedId,
        thread_id: linkedId,
        thread_name: channelName(channel),
      };
      return { ok: true, to, targetListener: listener, archived: Boolean(channel.archived), viaPolicy: grant.viaPolicy };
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
      const explicitGrant = senderRoute.agent_message_targets.has(canonical);
      const policyGrant = !explicitGrant && Boolean(ctx.table.agentMessagePolicy?.allow_all_peers);
      if (!explicitGrant && !policyGrant) return deny();
      if (slash >= 0 && !isValidPeerThreadSpec(targetThreadSpec)) return unknown();
      const to = {
        project: pair.project,
        provider: null,
        conversation_id: null,
        machine: pair.label,
        ...(targetThreadSpec ? { thread: targetThreadSpec } : {}),
      };
      return { ok: true, peer: true, to, targetThread: targetThreadSpec, targetListener: null, archived: false, viaPolicy: policyGrant };
    }

    if (slash >= 0) {
      const projectName = targetHead;
      const threadSpec = targetThreadSpec;
      const projectRoute = projectName === "root" ? null : (ctx.table.projects.get(projectName) ?? null);
      const grant = checkLocalGrant(ctx.table, senderRoute, projectRoute);
      if (!grant.granted) return deny();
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
          return { ok: true, to, targetListener: listener, archived: Boolean(byId.archived), viaPolicy: grant.viaPolicy };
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
      return { ok: true, to, targetListener: connection, archived: Boolean(channel.archived), viaPolicy: grant.viaPolicy };
    }

    const targetRoute = rawTarget === "root" ? null : (ctx.table.projects.get(rawTarget) ?? null);
    const grant = checkLocalGrant(ctx.table, senderRoute, targetRoute);
    if (!grant.granted) return deny();
    const to = conversationOf(targetRoute);
    return { ok: true, to, targetListener: findListener(to), archived: false, viaPolicy: grant.viaPolicy };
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
    peerChannelId = null, peerMessageId = null, peerExtraPart1Ids = null, peerPartMessageIds = null,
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
      ...(Array.isArray(peerExtraPart1Ids) && peerExtraPart1Ids.length > 0 ? { peer_extra_part1_ids: peerExtraPart1Ids } : {}),
      ...(Array.isArray(peerPartMessageIds) && peerPartMessageIds.length > 1 ? { peer_part_message_ids: peerPartMessageIds } : {}),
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

  function onListenerHello(connection) {
    if (!isCapableListener(connection)) return;
    const acting = conversationOf(connection.route);
    for (const delivery of deliveries.values()) {
      if (delivery.acked) continue;
      if (delivery.to_launch !== connection.keyFingerprint) continue;
      if (!sameConversation(delivery.to, acting)) continue;
      deliver(connection, delivery.event);
    }
    peerExchanges.wakePendingSettleForListener(connection);
  }

  async function sendNotice(exchange, { deliveryId, outcome, code = null, text }) {
    const ts = new Date().toISOString();
    const target = statusConversation(exchange.to);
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

  function needsMarks(exchange, emoji) {
    return Boolean(
      (exchange.sender_post && !exchange.marks.has(`sender:${emoji}`))
      || (exchange.receiver_post && !exchange.marks.has(`receiver:${emoji}`))
      || (isPeerInbound(exchange) && emoji === MARK_FAILED && exchange.reply_sender_post && !exchange.marks.has(`reply:sender:${emoji}`))
      || (emoji === MARK_FAILED && peerExchanges.needsPeerFailedMark(exchange)),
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
    if (isPeerInbound(exchange) && exchange.reply_sender_post) {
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
    if (isPeerInbound(exchange)) {
      await peerExchanges.markPeerFailed(exchange);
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
    const isInboundPeer = isPeerInbound(exchange);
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
    if (code && isPeerOutbound(exchange)) exchange.peer_state = code;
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
    if (closed || !deliverNotice || isPeerInbound(exchange)) return;
    await sendNotice(exchange, {
      deliveryId: exchange.expired_delivery_id,
      outcome: "expired",
      text: `Agent Request ${exchange.request_id} to ${formatConversationLabel(exchange.to)} expired`,
    });
  }

  async function transitionToExpired(exchange, { bestEffort = false, reason = null } = {}) {
    clearExpiry(exchange);
    const isInboundPeer = isPeerInbound(exchange);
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
      if (isPeerOutbound(exchange) && exchange.peer_post_parts[0]?.message_id) {
        const preExpiry = await peerExchanges.checkBeforeExpiry(exchange);
        if (preExpiry.action !== "expire") return;
        expiryReason = preExpiry.reason;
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
    peerExchanges.reschedulePendingSettleRequests();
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
    peerExchanges.reschedulePendingSettleRequests();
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
          isExpanded: () => Boolean(exchange.sender_post_expanded),
          setExpanded: value => { exchange.sender_post_expanded = Boolean(value); },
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
          getLinkedUrl: () => exchange.receiver_post_linked_url ?? null,
          setLinkedUrl: url => { exchange.receiver_post_linked_url = url; },
          isExpanded: () => Boolean(exchange.receiver_post_expanded),
          setExpanded: value => { exchange.receiver_post_expanded = Boolean(value); },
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
          isExpanded: () => Boolean(exchange.reply_sender_post_expanded),
          setExpanded: value => { exchange.reply_sender_post_expanded = Boolean(value); },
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
          getLinkedUrl: () => exchange.reply_receiver_post_linked_url ?? null,
          setLinkedUrl: url => { exchange.reply_receiver_post_linked_url = url; },
          isExpanded: () => Boolean(exchange.reply_receiver_post_expanded),
          setExpanded: value => { exchange.reply_receiver_post_expanded = Boolean(value); },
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
    direction,
    label,
    text,
    counterpartUrl = null,
    contextPct,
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

    const card = buildRecordCard({
      kind,
      side,
      direction,
      label,
      requestId: exchange.request_id,
      text,
      expanded: false,
      counterpartUrl,
    });

    try {
      const posted = await postRecord(context, {
        mode: isWebhook ? "webhook" : "bot",
        route,
        channelId: conversation.conversation_id,
        card,
        contextPct,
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
      if (counterpartUrl) slot.setLinkedUrl?.(counterpartUrl);
      slot.setDone(true);
      await appendBestEffort({
        type: "post",
        request_id: exchange.request_id,
        kind,
        side,
        channel_id: posted.channel_id,
        message_id: posted.message_id,
        message_ids: posted.message_ids,
        ...(counterpartUrl ? { linked_url: counterpartUrl } : {}),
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
    await withCardEditLock(`${toggleKeyForRequestId(exchange.request_id)}:${kind}:sender`, async () => {
      const slot = postSlot(exchange, kind, "sender");
      if (slot?.getLinkedUrl?.() === counterpartUrl) return;
      const bodyText = kind === "reply" ? (exchange.reply_info?.text ?? "") : exchange.text;
      const card = buildRecordCard({
        kind,
        side: "sender",
        direction: "to",
        label: targetLabel,
        requestId: exchange.request_id,
        text: bodyText,
        expanded: Boolean(slot?.isExpanded?.()),
        counterpartUrl,
      });
      try {
        await editWebhookRecord({
          context,
          route,
          secret: post.secret,
          fallbackBot: Boolean(post.fallbackBot),
          messageId: post.message_id,
          card,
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
    });
  }

  async function postRequestSenderSide(exchange, { guildId, senderRoute, contextPct }) {
    const result = await postExchangeRecord(exchange, {
      kind: "request",
      side: "sender",
      conversation: exchange.from,
      route: senderRoute,
      direction: "to",
      label: formatConversationLabel(exchange.to),
      text: exchange.text,
      contextPct,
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
    const result = await postExchangeRecord(exchange, {
      kind: "request",
      side: "receiver",
      conversation: exchange.to,
      direction: "from",
      label: formatConversationLabel(exchange.from),
      text: exchange.text,
      counterpartUrl: senderUrl ?? null,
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
    const deliveredExpiresAt = isPeerInbound(exchange)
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

  async function postReplyReplierSide(exchange, { guildId, replierRoute, from, text, contextPct }) {
    const result = await postExchangeRecord(exchange, {
      kind: "reply",
      side: "sender",
      conversation: from,
      route: replierRoute,
      direction: "to",
      label: formatConversationLabel(exchange.from),
      text,
      contextPct,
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
    const result = await postExchangeRecord(exchange, {
      kind: "reply",
      side: "receiver",
      conversation: exchange.from,
      direction: "from",
      label: formatConversationLabel(from),
      text,
      counterpartUrl: replierUrl ?? null,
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

  const peerExchanges = createPeerExchanges({
    context,
    getTable,
    peerChannel: activePeerChannel,
    ledger,
    exchanges,
    findListener,
    listThreadListeners,
    log,
    isClosed: () => closed,
    trackTimeout,
    clearTrackedTimeout,
    fetchChannel,
    appendBestEffort,
    defaults: {
      DEFAULT_LIMITS,
      DEFAULT_TIMEOUT_MINUTES,
      MAX_TIMEOUT_MINUTES,
      MARK_REPLIED,
      MARK_FAILED,
    },
    lifecycle: {
      newExchange,
      recordRefusal,
      cacheReplyIdempotency(from, fromLaunch, idempotencyKey, entry) {
        if (!fromLaunch || !idempotencyKey) return;
        const cacheKey = idempotencyKeyFromParts("agent_reply", from.project, from.conversation_id, fromLaunch, idempotencyKey);
        storeIdempotency(cacheKey, entry);
      },
      withExchangeLock,
      waitForPostReady,
      scheduleExpiry,
      clearExpiry,
      clearFailRetry,
      transitionToExpired,
      transitionToFailed,
      failRequest,
      notifyFailed,
      exchangeNowMs,
      expiryRetryDelayMs,
      recoveryReadyWaitMs,
      onClockUpdated: rescheduleDiscordClockExchanges,
      onCatchUpFinished: rescheduleAllDiscordClockExchanges,
    },
    records: {
      publishRequest,
      postRequestReceiverSide,
      deliverRequestReceiverSide,
      linkRequestSenderSide,
      postReplyReplierSide,
      linkReplyReplierSide,
      postReplyAskerSide,
      deliverReplyAskerSide,
      markRequestSide,
      markReplySide,
      routeForConversation,
      conversationOf,
      isProjectPublicThread,
      isCapableListener,
    },
  });

  async function runRecoveredRequestPublish(exchange) {
    if (closed) return;
    if (exchange.state !== "open" && exchange.state !== "expired" && exchange.state !== "replied") return;
    const table = getTable?.() ?? null;
    if (isPeerOutbound(exchange)) {
      await peerExchanges.recoverOutboundPeerRequest(exchange, table);
    } else {
      const targetRoute = table?.projects.get(exchange.to.project);
      if (!targetRoute || targetRoute.remote || targetRoute.channel_id !== exchange.to_channel_id) {
        if (exchange.state === "open") {
          await withDeadline(null, () => failRequest(exchange, `target project ${exchange.to.project} is no longer available`));
        }
        return;
      }
      if (isPeerInbound(exchange)) {
        await peerExchanges.recoverInboundPeerRequest(exchange, table);
      } else {
        const senderRoute = routeForConversation(table, exchange.from, exchange.from_channel_id);
        await withDeadline(null, () => publishRequest(exchange, {
          guildId: table?.guildId ?? null,
          senderRoute,
          contextPct: exchange.context_pct,
        }));
      }
    }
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

  async function runRecoveredReplyPublish(exchange) {
    if (closed || exchange.state !== "replied" || !exchange.reply_info) return;
    const table = getTable?.() ?? null;
    const { from, text, ts, contextPct } = exchange.reply_info;
    if (isPeerInbound(exchange)) {
      await peerExchanges.recoverOutboundPeerReply(exchange, table);
      return;
    }
    if (isPeerOutbound(exchange) && from?.machine) {
      await peerExchanges.recoverInboundPeerReply(exchange, table);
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
      if (deliverNotice || isPeerInbound(exchange)) {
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
    await withDeadline(null, () => peerExchanges.markPeerPart1({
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
    const label = formatConversationLabel(to);
    const card = buildRecordCard({
      kind: "request",
      side: "sender",
      direction: "to",
      label,
      requestId,
      text,
      expanded: false,
      notDeliveredCode: code,
    });
    try {
      const posted = await postRecord(context, {
        mode: "webhook",
        route: senderRoute,
        card,
        contextPct,
      });
      undeliveredCards.set(requestId, {
        request_id: requestId,
        channel_id: posted.channel_id,
        message_id: posted.message_id,
        label,
        code,
        text,
        expanded: false,
      });
      await appendBestEffort({
        type: "post",
        request_id: requestId,
        kind: "request",
        side: "sender",
        channel_id: posted.channel_id,
        message_id: posted.message_id,
        message_ids: posted.message_ids,
        text,
        label,
        not_delivered_code: code,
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

      const { to, targetThread = null, targetListener, archived, peer: isPeer = false, viaPolicy = false } = resolved;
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
        const contextPct = normalizeContextPct(args.context_pct);

        // Mesh-policy sends from guest-enabled projects require owner approval
        // whenever the latest human input was a guest (or unknown after restart).
        const hasGuests = Array.isArray(senderRoute.guests) && senderRoute.guests.length > 0;
        const humanInput = conversationHumanInputs.get(from.conversation_id) ?? null;
        const guestTriggered = hasGuests && (!humanInput || !humanInput.is_owner);
        if (viaPolicy && guestTriggered) {
          const noticeDeliveryId = mintId("del");
          const requestedBy = humanInput && !humanInput.is_owner
            ? { id: humanInput.id, name: humanInput.name }
            : null;
          await ledger.append({
            type: "pending_approval",
            at: ts,
            request_id: requestId,
            delivery_id: noticeDeliveryId,
            from,
            to,
            raw_target: targetName,
            peer: isPeer,
            from_channel_id: senderRoute.channel_id,
            from_launch: fromLaunch,
            text: requestText,
            depth,
            timeout_minutes: timeoutMinutes,
            expires_at: expiresAt,
            idempotency_key: args.idempotency_key,
            ...(contextPct !== undefined ? { context_pct: contextPct } : {}),
            ...(requestedBy ? { requested_by: requestedBy } : {}),
          });
          recordRate(from.project, now);

          const approval = {
            request_id: requestId,
            delivery_id: noticeDeliveryId,
            from,
            to,
            raw_target: targetName,
            peer: isPeer,
            from_channel_id: senderRoute.channel_id,
            from_launch: fromLaunch,
            text: requestText,
            depth,
            timeout_minutes: timeoutMinutes,
            expires_at: expiresAt,
            expires_at_ms: expiresAtMs,
            idempotency_key: args.idempotency_key,
            context_pct: contextPct,
            requested_by: requestedBy,
            ts,
            state: "pending",
            card: null,
            timer: null,
          };
          pendingApprovals.set(requestId, approval);
          withDeadline(null, () => publishApprovalCard(approval))
            .catch(error => log?.(`agent_message_approval_post_failed id=${requestId} error=${error.message}`));
          scheduleApprovalExpiry(approval);
          log?.(`agent_request_pending_approval id=${requestId} from=${from.project} to=${isPeer ? `${to.machine}:${to.project}` : to.project}`);
          return { request_id: requestId, expires_at: expiresAt, depth, status: "pending_approval" };
        }

        const toLaunch = isPeer ? null : targetListener.keyFingerprint;
        const targetProjectRoute = isPeer ? null : ctx.table.projects.get(to.project);
        const requestDeliveryId = isPeer ? null : mintId("del");
        const fromMachine = isPeer ? ctx.table.machineLabel : null;
        const peerChannelId = isPeer ? ctx.table.peerChannelId : null;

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

        const exchange = newExchange({
          request_id: requestId,
          request_delivery_id: requestDeliveryId,
          context_pct: contextPct,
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
          peer_part1_ready: peerPart1Ready,
          resolve_peer_part1: resolvePeerPart1,
          peer_state: isPeer ? "not seen" : null,
          text: requestText,
          ts,
          depth,
          expires_at: expiresAt,
          expires_at_ms: expiresAtMs,
        });
        exchanges.set(requestId, exchange);

        const guildId = ctx.table.guildId;
        const sessionRoute = ctx.session.route;
        exchange.postReady = withDeadline(null, () => publishRequest(exchange, {
          guildId,
          senderRoute: sessionRoute,
          contextPct: args.context_pct,
          targetSide: isPeer ? peerExchanges.peerRequestTargetSide : localRequestTargetSide,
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
          && isPeerInbound(exchange)
          && exchange.reply_info
          && sameConversation(exchange.reply_info.from, from)
          && exchange.reply_info.from_launch === fromLaunch
          && exchange.reply_info.idempotency_key === args.idempotency_key
          && Date.now() - (exchange.reply_info.at_ms ?? Date.parse(exchange.reply_info.ts)) < IDEMPOTENCY_TTL_MS
        ) {
          const replierRoute = routeForConversation(ctx.table, exchange.reply_info.from, exchange.to_channel_id)
            ?? ctx.session.route;
          const outcome = await peerExchanges.finishOutboundPeerReply(exchange, {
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
        if (exchange.state === "open" && !isPeerInbound(exchange) && Date.now() >= exchange.expires_at_ms) {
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

        const isInboundPeer = isPeerInbound(exchange);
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

          const outcome = await peerExchanges.finishOutboundPeerReply(exchange, {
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
    const allowAllLocal = Boolean(ctx.table.agentMessagePolicy?.allow_all_local);
    const allowAllPeers = Boolean(ctx.table.agentMessagePolicy?.allow_all_peers);
    const list = [];
    const seenLocal = new Set();
    const seenPeer = new Set();

    const addLocalTarget = async (targetRoute) => {
      if (!targetRoute || targetRoute.remote || targetRoute.project === "root" || seenLocal.has(targetRoute.project)) return;
      seenLocal.add(targetRoute.project);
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
    };

    for (const targetName of senderRoute.agent_message_targets) {
      if (targetName === "root") continue;
      if (targetName.includes(":")) {
        const pair = parsePeerPair(targetName);
        if (!pair) continue;
        if (pair.label === ctx.table.machineLabel) continue;
        const peer = ctx.table.peers?.get(pair.label);
        if (!peer || !ctx.table.peerChannelId) continue;
        if (ownBotId && peer.bot_user_id === ownBotId) continue;
        const key = `${pair.label}:${pair.project}`;
        if (seenPeer.has(key)) continue;
        seenPeer.add(key);
        list.push({
          project: key,
          peer: true,
          machine: pair.label,
        });
        continue;
      }
      await addLocalTarget(ctx.table.projects.get(targetName));
    }

    if (allowAllLocal) {
      const allProjects = [...ctx.table.projects.values()].sort((a, b) => a.project.localeCompare(b.project));
      for (const targetRoute of allProjects) {
        await addLocalTarget(targetRoute);
      }
    }

    if (allowAllPeers && ctx.table.machineLabel && ctx.table.peerChannelId && ctx.table.peers) {
      const peerLabels = [...ctx.table.peers.values()].sort((a, b) => a.label.localeCompare(b.label));
      for (const peer of peerLabels) {
        if (peer.label === ctx.table.machineLabel) continue;
        if (ownBotId && peer.bot_user_id === ownBotId) continue;
        const wildcardKey = `${peer.label}:*`;
        if (seenPeer.has(wildcardKey)) continue;
        seenPeer.add(wildcardKey);
        list.push({
          project: wildcardKey,
          peer: true,
          machine: peer.label,
          wildcard: true,
        });
      }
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
          const extraPart1Ids = Array.isArray(record.peer_extra_part1_ids)
            ? record.peer_extra_part1_ids.filter((id) => isNonEmptyString(id) && id !== record.peer_message_id)
            : [];
          exchanges.set(record.request_id, newExchange({
            request_id: record.request_id,
            request_delivery_id: record.delivery_id ?? null,
            context_pct: record.context_pct,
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
            peer_extra_part1_ids: new Set(extraPart1Ids),
            peer_part1_timestamp: record.peer_part1_timestamp ?? null,
            sender_post_ref: record.sender_post ?? null,
            target_thread: record.target_thread ?? record.to?.thread ?? null,
            timeout_minutes: record.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES,
            peer_expiry_fixed: Boolean(record.from?.machine),
            peer_state: isOutboundPeer ? "not seen" : null,
            text: record.text,
            ts: record.at,
            depth: record.depth,
            expires_at: record.expires_at,
            expires_at_ms: Date.parse(record.expires_at),
            postReady: Promise.resolve(),
          }));
          const resolvedApproval = pendingApprovals.get(record.request_id);
          if (resolvedApproval && resolvedApproval.state === "pending") {
            resolvedApproval.state = "approved";
          }
          if (record.from?.machine) {
            const basePartIds = Array.isArray(record.peer_part_message_ids)
              ? record.peer_part_message_ids
              : (record.peer_message_id ? [record.peer_message_id] : []);
            peerExchanges.recordSeenPeer({
              fromMachine: record.from.machine,
              requestId: record.request_id,
              messageIds: [...basePartIds, ...extraPart1Ids],
              outcome: "taken",
            });
          } else {
            if (!resolvedApproval) addRateTimestamp(record.from.project, atMs);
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
          } else if (record.kind === "approval" && record.side === "sender") {
            const approval = pendingApprovals.get(record.request_id);
            if (approval && record.message_id && !record.error && !record.skipped) {
              approval.card = { channel_id: record.channel_id, message_id: record.message_id };
            }
          } else if (
            record.kind === "request"
            && record.side === "sender"
            && record.message_id
            && !record.error
            && !record.skipped
            && typeof record.text === "string"
            && atMs >= retentionCutoff
          ) {
            undeliveredCards.set(record.request_id, {
              request_id: record.request_id,
              channel_id: record.channel_id,
              message_id: record.message_id,
              label: record.label ?? "unknown",
              code: record.not_delivered_code ?? "not_delivered",
              text: record.text,
              expanded: false,
            });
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
          peerExchanges.onPeerMarkLedgerRecord(record, exchange);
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
          const resolvedApproval = pendingApprovals.get(record.request_id);
          if (resolvedApproval && resolvedApproval.state === "pending") {
            resolvedApproval.state = "approved";
          }
          if (record.from?.machine) {
            if (exchange) {
              exchange.peer_reply_channel_id = record.peer_channel_id ?? exchange.peer_channel_id ?? null;
              exchange.peer_reply_message_id = record.peer_message_id ?? null;
              exchange.peer_reply_request_post = record.request_post ?? null;
              exchange.peer_reply_post = record.reply_post ?? null;
            }
            peerExchanges.recordSeenPeerReply({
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
            if (record.code && isPeerOutbound(exchange)) exchange.peer_state = record.code;
            exchange.fail_delivery_id = record.delivery_id ?? null;
            exchange.fail_at_ms = atMs;
          }
          break;
        }
        case "pending_approval": {
          const approval = {
            request_id: record.request_id,
            delivery_id: record.delivery_id ?? null,
            from: record.from,
            to: record.to,
            raw_target: record.raw_target,
            peer: Boolean(record.peer),
            from_channel_id: record.from_channel_id ?? record.from.conversation_id,
            from_launch: record.from_launch,
            text: record.text,
            depth: record.depth,
            timeout_minutes: record.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES,
            expires_at: record.expires_at,
            expires_at_ms: Date.parse(record.expires_at),
            idempotency_key: record.idempotency_key,
            context_pct: record.context_pct,
            requested_by: record.requested_by ?? null,
            ts: record.at,
            state: "pending",
            card: null,
            timer: null,
          };
          pendingApprovals.set(record.request_id, approval);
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
                status: "pending_approval",
              },
            });
          }
          break;
        }
        case "approval_decision": {
          const approval = pendingApprovals.get(record.request_id);
          if (approval) {
            approval.state = record.decision;
            if (record.delivery_id) approval.delivery_id = record.delivery_id;
            approval.decision_code = record.code ?? null;
            approval.decision_reason = record.reason ?? null;
            approval.decision_at_ms = atMs;
          }
          break;
        }
        case "refusal": {
          if (atMs >= retentionCutoff) pushRecentRefusal(record);
          const resolvedApproval = pendingApprovals.get(record.request_id);
          if (resolvedApproval && resolvedApproval.state === "pending") {
            resolvedApproval.state = "approved";
          }
          if (record.from?.machine) {
            const extraPart1Ids = Array.isArray(record.peer_extra_part1_ids)
              ? record.peer_extra_part1_ids.filter((id) => isNonEmptyString(id) && id !== record.peer_message_id)
              : [];
            const partIds = Array.isArray(record.peer_part_message_ids)
              ? record.peer_part_message_ids.filter(isNonEmptyString)
              : (record.peer_message_id ? [record.peer_message_id] : []);
            peerExchanges.recordSeenPeer({
              fromMachine: record.from.machine,
              requestId: record.request_id,
              messageIds: [...partIds, ...extraPart1Ids],
              ...(atMs >= retentionCutoff && record.request_id && !exchanges.has(record.request_id)
                ? { outcome: "refused", code: record.code }
                : {}),
            });
            if (atMs >= retentionCutoff && record.peer_channel_id && record.peer_message_id) {
              for (const messageId of [record.peer_message_id, ...extraPart1Ids]) {
                inboundPeerRefusals.push({
                  requestId: record.request_id ?? null,
                  channelId: record.peer_channel_id,
                  messageId,
                  code: record.code,
                });
              }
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
      if (pendingApprovals.get(delivery.request_id)?.state === "pending") return true;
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
    const keptApprovalIds = new Set();
    for (const [requestId, approval] of pendingApprovals) {
      const lastAtMs = exchangeLastAtMs.get(requestId) ?? 0;
      if (approval.state === "pending" || pendingRequestIds.has(requestId) || lastAtMs >= retentionCutoff) {
        keptApprovalIds.add(requestId);
      }
    }

    const keptRecords = readResult.records.filter(record => {
      if (record.type === "refusal") return Date.parse(record.at) >= retentionCutoff;
      if (record.type === "delivery") {
        const delivery = deliveries.get(record.delivery_id);
        if (!delivery) return false;
        if (!delivery.acked) return isPendingKept(delivery);
        return (exchanges.has(record.request_id) && keptExchangeIds.has(record.request_id))
          || (pendingApprovals.has(record.request_id) && keptApprovalIds.has(record.request_id));
      }
      if (exchanges.has(record.request_id)) return keptExchangeIds.has(record.request_id);
      if (pendingApprovals.has(record.request_id)) return keptApprovalIds.has(record.request_id);
      if (record.type === "post" || record.type === "post_chunk" || record.type === "peer_mark") {
        return Date.parse(record.at) >= retentionCutoff;
      }
      return false;
    });

    for (const requestId of [...exchanges.keys()]) {
      if (!keptExchangeIds.has(requestId)) exchanges.delete(requestId);
    }
    for (const requestId of [...pendingApprovals.keys()]) {
      if (!keptApprovalIds.has(requestId)) pendingApprovals.delete(requestId);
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
        pendingApprovals.clear();
        undeliveredCards.clear();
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
        && isPeerInbound(exchange)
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
        isPeerOutbound(exchange)
        && exchange.state === "open"
        && (
          !exchange.sender_post_done
          || !exchange.peer_post_done
          || !exchange.peer_expiry_fixed
          || (Boolean(exchange.sender_post) && !exchange.sender_post_linked_url)
        ),
      );
      const needsInboundPeerMark = peerExchanges.needsInboundPeerTakenMark(exchange);
      const needsOutboundPeerReplyRecovery = Boolean(
        exchange.state === "replied"
        && isPeerInbound(exchange)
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
        && isPeerOutbound(exchange)
        && exchange.reply_info?.from?.machine
        && Date.parse(exchange.reply_info.ts) >= retentionCutoff
        && (
          (Boolean(peerReplyChannelId && exchange.peer_reply_message_id)
            && !peerExchanges.hasPlacedPeerMark(peerReplyChannelId, exchange.peer_reply_message_id, PEER_MARK_TAKEN))
          || !exchange.reply_receiver_post_done
          || (Boolean(exchange.sender_post) && !exchange.marks.has(`sender:${MARK_REPLIED}`))
          || (Boolean(exchange.sender_post && expectedRepointUrl) && exchange.sender_post_linked_url !== expectedRepointUrl)
          || replyDeliveryPending
        ),
      );
      if (
        exchange.state === "open"
        && isPeerOutbound(exchange)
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
          && !isPeerOutbound(exchange)
          && !isPeerInbound(exchange)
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
        && (exchange.fail_delivery_id || isPeerInbound(exchange))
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
        && (exchange.expired_delivery_id || isPeerInbound(exchange))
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
      if (peerExchanges.hasPlacedPeerMark(refusal.channelId, refusal.messageId, emoji) || queuedRefusalMarks.has(markKey)) continue;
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

    for (const approval of pendingApprovals.values()) {
      if (approval.state === "pending") {
        if (approval.expires_at_ms <= startNow) {
          expirePendingApproval(approval)
            .catch(error => log?.(`agent_message_approval_expire_failed id=${approval.request_id} error=${error.message}`));
        } else {
          if (!approval.card) {
            withDeadline(null, () => publishApprovalCard(approval))
              .catch(error => log?.(`agent_message_approval_post_failed id=${approval.request_id} error=${error.message}`));
          }
          scheduleApprovalExpiry(approval);
        }
        continue;
      }
      if (
        (approval.state === "denied" || approval.state === "expired" || approval.state === "failed")
        && approval.delivery_id
        && (approval.decision_at_ms ?? 0) >= retentionCutoff
        && !deliveries.has(approval.delivery_id)
        && !ackedDeliveryIds.has(approval.delivery_id)
        && !droppedDeliveryIds.has(approval.delivery_id)
      ) {
        recoverApprovalDecision(approval)
          .catch(error => log?.(`agent_message_approval_recover_failed id=${approval.request_id} error=${error.message}`));
      }
    }
  }

  function status() {
    const table = getTable?.() ?? null;
    const policy = table?.agentMessagePolicy ?? { allow_all_local: false, allow_all_peers: false };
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
    const openApprovals = [];
    for (const approval of pendingApprovals.values()) {
      if (approval.state !== "pending") continue;
      openApprovals.push({
        request_id: approval.request_id,
        from: statusConversation(approval.from),
        to: statusConversation(approval.to),
        opened_at: approval.ts,
        expires_at: approval.expires_at,
        depth: approval.depth,
        ...(approval.requested_by ? { requested_by: approval.requested_by } : {}),
      });
    }
    const policyActive = Boolean(policy.allow_all_local || policy.allow_all_peers);
    return {
      ledger: ledger.health(),
      ...(policyActive
        ? {
          policy: {
            allow_all_local: Boolean(policy.allow_all_local),
            allow_all_peers: Boolean(policy.allow_all_peers),
          },
        }
        : {}),
      open_requests: openRequests,
      ...(openApprovals.length > 0 ? { pending_approvals: openApprovals } : {}),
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
      if (exchange.state !== "open" || !isPeerInbound(exchange)) continue;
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
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    peerExchanges.close();
    for (const exchange of exchanges.values()) {
      clearExpiry(exchange);
      clearFailRetry(exchange);
    }
    for (const approval of pendingApprovals.values()) {
      clearApprovalTimer(approval);
    }
  }

  function clearApprovalTimer(approval) {
    if (approval?.timer) {
      clearTimeout(approval.timer);
      approval.timer = null;
    }
  }

  function scheduleApprovalExpiry(approval) {
    clearApprovalTimer(approval);
    if (closed || approval.state !== "pending") return;
    const delay = Math.max(0, approval.expires_at_ms - Date.now());
    approval.timer = setTimeout(() => {
      approval.timer = null;
      expirePendingApproval(approval)
        .catch(error => log?.(`agent_message_approval_expire_failed id=${approval.request_id} error=${error.message}`));
    }, delay);
    approval.timer.unref?.();
  }

  async function publishApprovalCard(approval) {
    if (closed || approval.state !== "pending" || approval.card) return;
    if (!(await waitForGatewayReady(recoveryReadyWaitMs()))) return;
    await withApprovalLock(approval.request_id, async () => {
      if (closed || approval.state !== "pending" || approval.card) return;
      if (await isThreadArchived(approval.from)) return;
      const card = buildApprovalCard({
        label: formatConversationLabel(approval.to),
        requestId: approval.request_id,
        text: approval.text,
        requestedBy: approval.requested_by,
        status: "pending",
      });
      const posted = await postRecord(context, {
        mode: "bot",
        channelId: approval.from.conversation_id,
        card,
      });
      approval.card = { channel_id: posted.channel_id, message_id: posted.message_id };
      await appendBestEffort({
        type: "post",
        request_id: approval.request_id,
        kind: "approval",
        side: "sender",
        channel_id: posted.channel_id,
        message_id: posted.message_id,
      });
    });
  }

  async function updateApprovalCard(interaction, approval, card) {
    try {
      await respondInteractionUpdate(interaction, card);
    } catch (error) {
      log?.(`agent_message_approval_interaction_update_failed id=${approval.request_id} error=${error.message}`);
      if (approval.card) {
        await withDeadline(null, () => editBotCard(context, {
          channelId: approval.card.channel_id,
          messageId: approval.card.message_id,
          card,
        })).catch(editError => log?.(`agent_message_approval_edit_failed id=${approval.request_id} error=${editError.message}`));
      }
    }
  }

  async function recoverApprovalDecision(approval) {
    if (closed) return;
    await withApprovalLock(approval.request_id, async () => {
      if (closed) return;
      const label = formatConversationLabel(approval.to);
      const outcome = approval.state === "expired" ? "expired" : "failed";
      const code = approval.decision_code
        ?? (approval.state === "denied" ? "owner_denied"
          : approval.state === "expired" ? "approval_expired" : "request_failed");
      const text = approval.state === "denied"
        ? `Owner denied Agent Request ${approval.request_id} to ${label}.`
        : approval.state === "expired"
          ? `Agent Request ${approval.request_id} to ${label} expired without owner approval.`
          : `Agent Request ${approval.request_id} to ${label} could not be sent after approval: ${approval.decision_reason ?? code}.`;
      if (approval.card && await waitForGatewayReady(recoveryReadyWaitMs())) {
        const card = buildApprovalCard({
          label,
          requestId: approval.request_id,
          text: approval.text,
          requestedBy: approval.requested_by,
          status: approval.state,
          ...(approval.state === "failed" && code ? { detail: code } : {}),
        });
        await withDeadline(null, () => editBotCard(context, {
          channelId: approval.card.channel_id,
          messageId: approval.card.message_id,
          card,
        })).catch(error => log?.(`agent_message_approval_edit_failed id=${approval.request_id} error=${error.message}`));
      }
      await sendNotice({ ...approval, sender_post: approval.card }, {
        deliveryId: approval.delivery_id,
        outcome,
        code,
        text,
      });
    });
  }

  async function expirePendingApproval(approval) {
    if (closed) return;
    await withApprovalLock(approval.request_id, async () => {
      if (closed || approval.state !== "pending") return;
      clearApprovalTimer(approval);
      const deliveryId = approval.delivery_id ?? mintId("del");
      await appendBestEffort({
        type: "approval_decision",
        request_id: approval.request_id,
        decision: "expired",
        delivery_id: deliveryId,
      });
      approval.state = "expired";
      if (approval.card) {
        const card = buildApprovalCard({
          label: formatConversationLabel(approval.to),
          requestId: approval.request_id,
          text: approval.text,
          requestedBy: approval.requested_by,
          status: "expired",
        });
        await withDeadline(null, () => editBotCard(context, {
          channelId: approval.card.channel_id,
          messageId: approval.card.message_id,
          card,
        })).catch(error => log?.(`agent_message_approval_edit_failed id=${approval.request_id} error=${error.message}`));
      }
      await sendNotice({ ...approval, sender_post: approval.card }, {
        deliveryId,
        outcome: "expired",
        code: "approval_expired",
        text: `Agent Request ${approval.request_id} to ${formatConversationLabel(approval.to)} expired without owner approval.`,
      });
    });
  }

  function findPendingApprovalByKey(key) {
    const direct = pendingApprovals.get(key);
    if (direct) return direct;
    for (const candidate of pendingApprovals.values()) {
      if (toggleKeyForRequestId(candidate.request_id) === key) return candidate;
    }
    return null;
  }

  async function handleApprovalInteraction(interaction, customId) {
    if (closed) {
      await respondInteractionEphemeral(interaction, "Router is shutting down.").catch(() => {});
      return true;
    }
    const parsed = parseApprovalCustomId(customId);
    if (!parsed) {
      await respondInteractionEphemeral(interaction, "This Agent Message approval button is invalid.");
      return true;
    }
    const userId = String(interaction.user?.id ?? interaction.member?.user?.id ?? "");
    const channelId = String(interaction.channelId ?? interaction.channel?.id ?? "");
    const messageId = String(interaction.message?.id ?? "");
    const initialTable = getTable?.() ?? null;
    if (!initialTable || userId !== initialTable.ownerId) {
      await respondInteractionEphemeral(interaction, "Only the server owner can approve or deny this Agent Request.");
      return true;
    }

    const approval = findPendingApprovalByKey(parsed.requestId);
    if (!approval) {
      await respondInteractionEphemeral(interaction, "This Agent Request approval is no longer pending.");
      return true;
    }

    await withApprovalLock(approval.request_id, async () => {
      if (closed) {
        await respondInteractionEphemeral(interaction, "Router is shutting down.").catch(() => {});
        return;
      }
      const latestTable = getTable?.() ?? initialTable;
      if (!latestTable || userId !== latestTable.ownerId) {
        await respondInteractionEphemeral(interaction, "Only the server owner can approve or deny this Agent Request.");
        return;
      }
      if (
        approval.state !== "pending"
        || !approval.card
        || String(approval.card.channel_id) !== channelId
        || String(approval.card.message_id) !== messageId
      ) {
        await respondInteractionEphemeral(interaction, "This Agent Request approval is no longer pending.");
        return;
      }
      if (approval.expires_at_ms <= Date.now()) {
        await respondInteractionEphemeral(interaction, "This Agent Request approval has expired.");
        return;
      }
      clearApprovalTimer(approval);
      const label = formatConversationLabel(approval.to);

      if (parsed.action === "deny") {
        const deliveryId = approval.delivery_id ?? mintId("del");
        await appendBestEffort({
          type: "approval_decision",
          request_id: approval.request_id,
          decision: "denied",
          by_user_id: userId,
          delivery_id: deliveryId,
        });
        approval.state = "denied";
        const deniedCard = buildApprovalCard({
          label,
          requestId: approval.request_id,
          text: approval.text,
          requestedBy: approval.requested_by,
          status: "denied",
        });
        await updateApprovalCard(interaction, approval, deniedCard);
        await sendNotice({ ...approval, sender_post: approval.card }, {
          deliveryId,
          outcome: "failed",
          code: "owner_denied",
          text: `Owner denied Agent Request ${approval.request_id} to ${label}.`,
        });
        log?.(`agent_request_denied id=${approval.request_id} by=${userId}`);
        return;
      }

      // Owner approved: re-validate sender route, channel identity, target grant/policy, and liveness.
      const senderRoute = latestTable.projects.get(approval.from.project) ?? null;
      const senderValid = Boolean(
        senderRoute
        && !senderRoute.remote
        && senderRoute.project !== "root"
        && senderRoute.channel_id === approval.from_channel_id,
      );
      const syntheticRoute = senderValid
        ? {
            ...senderRoute,
            ...(approval.from.thread_id
              ? {
                  thread_id: approval.from.thread_id,
                  parent_channel_id: senderRoute.channel_id,
                  channel_id: approval.from.conversation_id,
                  type: approval.from.provider,
                }
              : {}),
          }
        : null;
      const approveCtx = {
        table: latestTable,
        bot: context.bot,
        discord: context.discord,
        session: { route: syntheticRoute ?? { project: approval.from.project, channel_id: approval.from.conversation_id } },
      };
      const resolved = senderValid
        ? await resolveTarget(approveCtx, senderRoute, approval.raw_target)
        : {
            ok: false,
            code: "not_granted",
            message: senderRoute
              ? `sender project ${approval.from.project} is no longer on this channel`
              : `unknown project: ${approval.from.project}`,
          };

      let failCode = null;
      let failMessage = null;
      if (!resolved.ok) {
        failCode = resolved.code;
        failMessage = resolved.message;
      } else if (!resolved.peer && (resolved.archived || !isCapableListener(resolved.targetListener))) {
        failCode = resolved.archived ? "target_closed" : "target_offline";
        failMessage = resolved.archived
          ? `${formatConversationLabel(resolved.to)} is archived`
          : `${formatConversationLabel(resolved.to)} has no live agent_messages listener`;
      }

      if (failCode) {
        const deliveryId = approval.delivery_id ?? mintId("del");
        await appendBestEffort({
          type: "approval_decision",
          request_id: approval.request_id,
          decision: "failed",
          code: failCode,
          reason: failCode,
          by_user_id: userId,
          delivery_id: deliveryId,
        });
        approval.state = "failed";
        const failedCard = buildApprovalCard({
          label,
          requestId: approval.request_id,
          text: approval.text,
          requestedBy: approval.requested_by,
          status: "failed",
          detail: failCode,
        });
        await updateApprovalCard(interaction, approval, failedCard);
        await sendNotice({ ...approval, sender_post: approval.card }, {
          deliveryId,
          outcome: "failed",
          code: failCode,
          text: `Agent Request ${approval.request_id} to ${label} could not be sent after approval: ${failMessage}.`,
        });
        return;
      }

      const isPeer = Boolean(resolved.peer);
      const to = resolved.to;
      const targetThread = resolved.targetThread ?? null;
      const now = Date.now();
      const ts = new Date(now).toISOString();
      const expiresAtMs = now + approval.timeout_minutes * minuteMs();
      const expiresAt = new Date(expiresAtMs).toISOString();
      const toLaunch = isPeer ? null : resolved.targetListener.keyFingerprint;
      const targetProjectRoute = isPeer ? null : latestTable.projects.get(to.project);
      const requestDeliveryId = isPeer ? null : mintId("del");
      const fromMachine = isPeer ? latestTable.machineLabel : null;
      const peerChannelId = isPeer ? latestTable.peerChannelId : null;

      try {
        await ledger.append({
          type: "request",
          at: ts,
          request_id: approval.request_id,
          ...(requestDeliveryId ? { delivery_id: requestDeliveryId } : {}),
          from: approval.from,
          to,
          from_channel_id: senderRoute.channel_id,
          ...(targetProjectRoute ? { to_channel_id: targetProjectRoute.channel_id } : {}),
          from_launch: approval.from_launch,
          ...(toLaunch ? { to_launch: toLaunch } : {}),
          ...(isPeer ? { from_machine: fromMachine, peer_channel_id: peerChannelId, timeout_minutes: approval.timeout_minutes } : {}),
          text: approval.text,
          depth: approval.depth,
          expires_at: expiresAt,
          idempotency_key: approval.idempotency_key,
          ...(approval.context_pct !== undefined ? { context_pct: approval.context_pct } : {}),
        });
      } catch (error) {
        scheduleApprovalExpiry(approval);
        log?.(`agent_request_approve_ledger_error id=${approval.request_id} error=${error.message}`);
        await respondInteractionEphemeral(interaction, "Agent message ledger is currently unavailable; please try again.").catch(() => {});
        return;
      }
      await appendBestEffort({
        type: "approval_decision",
        request_id: approval.request_id,
        decision: "approved",
        by_user_id: userId,
      });
      approval.state = "approved";

      let resolvePeerPart1 = null;
      const peerPart1Ready = isPeer
        ? new Promise(resolve => { resolvePeerPart1 = resolve; })
        : null;
      const exchange = newExchange({
        request_id: approval.request_id,
        request_delivery_id: requestDeliveryId,
        context_pct: approval.context_pct,
        from: approval.from,
        to,
        from_channel_id: senderRoute.channel_id,
        to_channel_id: targetProjectRoute?.channel_id ?? null,
        from_launch: approval.from_launch,
        to_launch: toLaunch,
        from_machine: fromMachine,
        peer_channel_id: peerChannelId,
        target_thread: targetThread,
        timeout_minutes: approval.timeout_minutes,
        peer_part1_ready: peerPart1Ready,
        resolve_peer_part1: resolvePeerPart1,
        peer_state: isPeer ? "not seen" : null,
        text: approval.text,
        ts,
        depth: approval.depth,
        expires_at: expiresAt,
        expires_at_ms: expiresAtMs,
      });
      exchanges.set(approval.request_id, exchange);

      const approvedCard = buildApprovalCard({
        label: formatConversationLabel(to),
        requestId: approval.request_id,
        text: approval.text,
        requestedBy: approval.requested_by,
        status: "approved",
      });
      await updateApprovalCard(interaction, approval, approvedCard);

      exchange.postReady = withDeadline(null, () => publishRequest(exchange, {
        guildId: latestTable.guildId,
        senderRoute: syntheticRoute,
        contextPct: approval.context_pct,
        targetSide: isPeer ? peerExchanges.peerRequestTargetSide : localRequestTargetSide,
      })).catch(error => log?.(`agent_message_publish_failed id=${approval.request_id} error=${error.message}`))
        .finally(() => { exchange.resolve_peer_part1?.(); });
      scheduleExpiry(exchange);
      log?.(`agent_request_approved id=${approval.request_id} by=${userId} to=${isPeer ? `${to.machine}:${to.project}` : to.project}`);
    });
    return true;
  }

  async function isInteractionUserAllowed(table, channelId, channel, userId) {
    if (!table || !userId || !channelId) return false;
    if (userId === table.ownerId) return true;
    if (table.rootChannels.has(channelId)) return table.rootAllowedUserIds.has(userId);
    const channelRoute = table.channels.get(channelId);
    if (channelRoute) return channelRoute.guests.includes(userId);
    const thread = await threadRoute(table, channelId, channel, context.discord?.client);
    if (thread) return thread.guests.includes(userId);
    return false;
  }

  function resolveCardCounterpartUrl(exchange, slot, kind, side, guildId) {
    const stored = slot?.getLinkedUrl?.();
    if (stored) return stored;
    if (kind === "request" && side === "sender" && exchange.receiver_post) {
      return messageLink(guildId, exchange.receiver_post.channel_id, exchange.receiver_post.message_id);
    }
    if (kind === "request" && side === "receiver") {
      const ref = exchange.sender_post ?? exchange.sender_post_ref;
      if (ref?.channel_id && ref?.message_id) return messageLink(guildId, ref.channel_id, ref.message_id);
    }
    if (kind === "reply" && side === "sender" && exchange.reply_receiver_post) {
      return messageLink(guildId, exchange.reply_receiver_post.channel_id, exchange.reply_receiver_post.message_id);
    }
    if (kind === "reply" && side === "receiver") {
      const ref = exchange.reply_sender_post ?? exchange.peer_reply_post;
      if (ref?.channel_id && ref?.message_id) return messageLink(guildId, ref.channel_id, ref.message_id);
    }
    return null;
  }

  function findExchangeByToggleKey(toggleKey) {
    const direct = exchanges.get(toggleKey);
    if (direct) return direct;
    for (const candidate of exchanges.values()) {
      if (toggleKeyForRequestId(candidate.request_id) === toggleKey) return candidate;
    }
    return null;
  }

  function findUndeliveredByToggleKey(toggleKey) {
    const direct = undeliveredCards.get(toggleKey);
    if (direct) return direct;
    for (const candidate of undeliveredCards.values()) {
      if (toggleKeyForRequestId(candidate.request_id) === toggleKey) return candidate;
    }
    return null;
  }

  function resolveCardSpec(parsed, channelId, messageId, table) {
    const exchange = findExchangeByToggleKey(parsed.requestId);
    if (exchange) {
      const slot = postSlot(exchange, parsed.kind, parsed.side);
      const postRef = slot?.getPost?.();
      if (!postRef || String(postRef.channel_id) !== channelId || String(postRef.message_id) !== messageId) {
        return null;
      }
      if (parsed.kind === "reply" && !exchange.reply_info) return null;
      const direction = parsed.side === "receiver" ? "from" : "to";
      let label;
      let text;
      if (parsed.kind === "request") {
        label = formatConversationLabel(parsed.side === "receiver" ? exchange.from : exchange.to);
        text = exchange.text;
      } else {
        label = formatConversationLabel(parsed.side === "receiver" ? exchange.reply_info.from : exchange.from);
        text = exchange.reply_info.text;
      }
      return {
        kind: parsed.kind,
        side: parsed.side,
        direction,
        label,
        requestId: exchange.request_id,
        text,
        counterpartUrl: resolveCardCounterpartUrl(exchange, slot, parsed.kind, parsed.side, table?.guildId ?? null),
        notDeliveredCode: null,
        setExpanded: value => slot.setExpanded(value),
      };
    }

    if (parsed.kind === "request" && parsed.side === "sender") {
      const undelivered = findUndeliveredByToggleKey(parsed.requestId);
      if (
        undelivered
        && String(undelivered.channel_id) === channelId
        && String(undelivered.message_id) === messageId
      ) {
        return {
          kind: "request",
          side: "sender",
          direction: "to",
          label: undelivered.label,
          requestId: undelivered.request_id,
          text: undelivered.text,
          counterpartUrl: null,
          notDeliveredCode: undelivered.code,
          setExpanded: value => { undelivered.expanded = Boolean(value); },
        };
      }
    }
    return null;
  }

  function isButtonInteraction(interaction) {
    if (typeof interaction.isButton === "function") return interaction.isButton();
    if (interaction.type !== undefined && interaction.type !== 3) return false;
    return true;
  }

  async function handleInteraction(interaction) {
    if (!interaction || !isButtonInteraction(interaction)) return false;
    const customId = interaction.customId ?? interaction.data?.custom_id ?? "";
    if (typeof customId !== "string") return false;
    if (customId.startsWith(APPROVAL_CUSTOM_ID_PREFIX)) {
      return handleApprovalInteraction(interaction, customId);
    }
    if (!customId.startsWith(TOGGLE_CUSTOM_ID_PREFIX)) return false;

    if (closed) {
      await respondInteractionEphemeral(interaction, "Router is shutting down.").catch(() => {});
      return true;
    }

    const parsed = parseToggleCustomId(customId);
    if (!parsed) {
      await respondInteractionEphemeral(interaction, "This Agent Message button is invalid.");
      return true;
    }

    const userId = String(interaction.user?.id ?? interaction.member?.user?.id ?? "");
    const channelId = String(interaction.channelId ?? interaction.channel?.id ?? "");
    const messageId = String(interaction.message?.id ?? "");
    const appId = interaction.applicationId ?? context.bot?.id ?? context.discord?.client?.user?.id ?? null;
    const initialTable = getTable?.() ?? null;
    if (!(await isInteractionUserAllowed(initialTable, channelId, interaction.channel ?? null, userId))) {
      await respondInteractionEphemeral(interaction, "You are not authorized to view this Agent Message.");
      return true;
    }

    const lockKey = `${parsed.requestId}:${parsed.kind}:${parsed.side}`;
    let deferred = false;
    if (cardEditLocks.has(lockKey) && appId) {
      await respondInteractionDeferUpdate(interaction);
      deferred = true;
    }

    const replyError = async text => {
      if (deferred && appId) {
        await sendInteractionFollowup(appId, interaction.token, text);
      } else {
        await respondInteractionEphemeral(interaction, text);
      }
    };

    let overflowToSend = [];
    let overflowRequestId = parsed.requestId;

    await withCardEditLock(lockKey, async () => {
      if (closed) {
        await replyError("Router is shutting down.").catch(() => {});
        return;
      }
      const latestTable = getTable?.() ?? initialTable;
      if (!(await isInteractionUserAllowed(latestTable, channelId, interaction.channel ?? null, userId))) {
        await replyError("You are not authorized to view this Agent Message.").catch(() => {});
        return;
      }
      const spec = resolveCardSpec(parsed, channelId, messageId, latestTable);
      if (!spec) {
        await replyError("This Agent Message is no longer in the Router ledger.");
        return;
      }
      const card = buildRecordCard({
        kind: spec.kind,
        side: spec.side,
        direction: spec.direction,
        label: spec.label,
        requestId: spec.requestId,
        text: spec.text,
        expanded: parsed.expand,
        counterpartUrl: spec.counterpartUrl,
        notDeliveredCode: spec.notDeliveredCode,
      });
      try {
        if (deferred && appId) {
          await editInteractionOriginal(appId, interaction.token, card);
        } else {
          await respondInteractionUpdate(interaction, card);
        }
      } catch (error) {
        if (isArchivedThreadError(error) || (error instanceof DiscordError && error.status === 404)) {
          await replyError("This Agent Message card can no longer be updated (message deleted or thread archived).").catch(() => {});
          return;
        }
        throw error;
      }
      spec.setExpanded(parsed.expand);
      if (parsed.expand && card.overflowChunks.length > 0) {
        overflowToSend = card.overflowChunks;
        overflowRequestId = spec.requestId;
      }
    });

    // Send overflow follow-ups outside the card lock so long messages never
    // stall subsequent clicks or counterpart link edits.
    if (overflowToSend.length > 0 && appId) {
      for (const chunk of overflowToSend) {
        try {
          await sendInteractionFollowup(appId, interaction.token, chunk);
        } catch (error) {
          log?.(`agent_message_overflow_followup_failed id=${overflowRequestId} error=${error.message}`);
        }
      }
    }
    return true;
  }

  return {
    load,
    request,
    reply,
    targets,
    ack,
    status,
    handleInteraction,
    noteConversationHumanInput,
    onListenerHello,
    onRoutesRefreshed,
    onPeerStartupReady: rescheduleAllDiscordClockExchanges,
    close,
  };
}

module.exports = { CAPABILITY, DEFAULT_TIMEOUT_MINUTES, MAX_TIMEOUT_MINUTES, createAgentMessages };
