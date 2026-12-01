"use strict";

// Peer exchange handlers for Agent Messages (ADR 0010): inbound Peer Channel
// requests, replies, reactions, startup settle delay, outbound peer request
// and reply posting, and peer mark/deduplication state.
const crypto = require("node:crypto");
const { envMs } = require("../deadlines.js");
const { withDeadline } = require("../discord-rest.js");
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
  minuteMs,
  normalizeEmoji,
  peerMarkForRefusalCode,
  refusalCodeForPeerMark,
} = require("../peer-channel/index.js");
const {
  formatConversationLabel,
  formatRecordChunks,
  formatRecordHeader,
  linkSuffixReserve,
  messageLink,
} = require("./record-format.js");

const DEFAULT_PEER_EXPIRY_GUARD_MS = 5000;
const DEFAULT_PEER_EXPIRY_RETRY_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_PEER_SETTLE_DELAY_MS = 45000;

const isId = value => typeof value === "string" && /^[\w-]+$/.test(value);
const mintId = prefix => `${prefix}-${crypto.randomBytes(6).toString("hex")}`;

const isPeerOutbound = exchange => Boolean(exchange?.to?.machine);
const isPeerInbound = exchange => Boolean(exchange?.from?.machine);

function peerExpiryGuardMs(env = process.env) {
  const configured = envMs("CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS", null, { env, allowZero: true });
  return configured !== null ? configured : Math.min(DEFAULT_PEER_EXPIRY_GUARD_MS, Math.round(minuteMs(env) / 12));
}

function peerExpiryRetryWindowMs(env = process.env) {
  return envMs("CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS", DEFAULT_PEER_EXPIRY_RETRY_WINDOW_MS, {
    env,
    allowZero: true,
  });
}

function peerSettleDelayMs(env = process.env) {
  return envMs("CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS", DEFAULT_PEER_SETTLE_DELAY_MS, { env, allowZero: true });
}

function peerConversation(raw, machine) {
  return {
    project: raw.project,
    provider: raw.provider,
    conversation_id: raw.conversation_id,
    machine,
    ...(raw.thread_id
      ? { thread_id: raw.thread_id, thread_name: raw.thread_name ?? null }
      : {}),
  };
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

function peerRequestKey(fromMachine, requestId) {
  return `${fromMachine}:${requestId}`;
}

function isSameInboundPeerRequestMeta(existing, { fromMachine, from, targetProject, targetThread }) {
  const existingTargetThread = existing?.target_thread ?? existing?.to?.thread_id ?? null;
  return Boolean(
    existing
    && existing.from?.machine === fromMachine
    && existing.from?.project === from.project
    && existing.from?.provider === from.provider
    && existing.from?.conversation_id === from.conversation_id
    && (existing.from?.thread_id ?? null) === (from.thread_id ?? null)
    && existing.to?.project === targetProject
    && existingTargetThread === (targetThread ?? null),
  );
}

function isSameInboundPeerRequest(existing, { fromMachine, from, targetProject, targetThread, text }) {
  return isSameInboundPeerRequestMeta(existing, { fromMachine, from, targetProject, targetThread })
    && existing.text === text;
}

function isSameInboundPeerRequestPart1(existing, {
  fromMachine,
  from,
  targetProject,
  targetThread,
  chars,
  sha256,
  bodyPrefix,
}) {
  return isSameInboundPeerRequestMeta(existing, { fromMachine, from, targetProject, targetThread })
    && typeof chars === "number"
    && existing.text.length === chars
    && typeof sha256 === "string"
    && sha256Hex(existing.text) === sha256
    && typeof bodyPrefix === "string"
    && existing.text.startsWith(bodyPrefix);
}

function channelName(channel) {
  return typeof channel?.name === "string" && channel.name.length > 0 ? channel.name : null;
}

function createPeerExchanges({
  context,
  getTable,
  peerChannel,
  ledger,
  exchanges,
  findListener,
  listThreadListeners,
  log,
  isClosed,
  defaults,
  lifecycle,
  records,
}) {
  const {
    DEFAULT_LIMITS,
    DEFAULT_TIMEOUT_MINUTES,
    MAX_TIMEOUT_MINUTES,
    MARK_REPLIED,
    MARK_FAILED,
  } = defaults;

  // Inbound Peer Channel deduplication: message IDs and `${fromMachine}:${requestId}` decisions.
  const seenPeerMessageIds = new Set();
  const seenPeerRequests = new Map();
  const seenPeerReplyMessageIds = new Set();
  const seenPeerReplies = new Set();
  // Peer Channel marks already placed by this Router: `${channelId}:${messageId}:${normalizedEmoji}`.
  const placedPeerMarks = new Set();
  const pendingTimers = new Set();
  // Startup settle window for inbound peer requests discovered by startup catch-up.
  // part1MessageId -> { inbound, expiresAtMs, settleDeadlineMs, timer }
  const pendingSettleRequests = new Map();
  let startupSettleDeadlineMs = context.gatewayReady ? null : Date.now() + peerSettleDelayMs();
  if (context.gatewayReady) {
    context.gatewayReady.then(() => {
      if (startupSettleDeadlineMs === null) {
        startupSettleDeadlineMs = Date.now() + peerSettleDelayMs();
      }
    });
  }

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

  async function fetchChannel(channelId) {
    try {
      return await context.discord?.client?.channels.fetch(channelId) ?? null;
    } catch {
      return null;
    }
  }

  async function appendBestEffort(fields) {
    try {
      return await ledger.append(fields);
    } catch (error) {
      log?.(`agent_message_ledger_failed type=${fields.type} error=${error.message}`);
      return null;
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
    if (isClosed()) return;
    const settleRemainingMs = entry.settleDeadlineMs - Date.now();
    const expiryRemainingMs = entry.expiresAtMs - peerChannel.discordNowMs() + 1;
    const delayMs = Math.max(0, Math.min(settleRemainingMs, expiryRemainingMs));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const key = entry.inbound.part1MessageId;
      if (isClosed() || !pendingSettleRequests.has(key)) return;
      pendingSettleRequests.delete(key);
      peerChannel.enqueueInbound?.(() => handleInboundPeerRequest({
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
    if (isClosed()) return;
    for (const entry of pendingSettleRequests.values()) {
      schedulePendingSettle(entry);
    }
  }

  function wakePendingSettleForListener(connection) {
    if (isClosed() || pendingSettleRequests.size === 0) return;
    const isThread = Boolean(connection.route.thread_id);
    for (const [part1MessageId, entry] of [...pendingSettleRequests.entries()]) {
      const target = entry.inbound.target;
      if (!target || target.project !== connection.route.project) continue;
      if (Boolean(target.thread) !== isThread) continue;
      clearPendingSettle(part1MessageId);
      const stillWithinSettle = Date.now() < entry.settleDeadlineMs;
      peerChannel.enqueueInbound?.(() => handleInboundPeerRequest({
        ...entry.inbound,
        fromStartupCatchUp: stillWithinSettle,
        settleDeadlineMs: stillWithinSettle ? entry.settleDeadlineMs : null,
      }));
    }
  }

  function hasPlacedPeerMark(channelId, messageId, emoji) {
    return placedPeerMarks.has(`${channelId}:${messageId}:${normalizeEmoji(emoji)}`);
  }

  function needsInboundPeerTakenMark(exchange) {
    if (!isPeerInbound(exchange) || exchange.state !== "open" || !exchange.peer_channel_id) return false;
    const takenNorm = normalizeEmoji(PEER_MARK_TAKEN);
    for (const messageId of peerPart1MessageIds(exchange)) {
      if (!placedPeerMarks.has(`${exchange.peer_channel_id}:${messageId}:${takenNorm}`)) {
        return true;
      }
    }
    return false;
  }

  function needsPeerFailedMark(exchange) {
    if (!isPeerInbound(exchange) || exchange.state !== "failed" || !exchange.peer_channel_id) return false;
    const failedNorm = normalizeEmoji(PEER_MARK_FAILED);
    for (const messageId of peerPart1MessageIds(exchange)) {
      if (!placedPeerMarks.has(`${exchange.peer_channel_id}:${messageId}:${failedNorm}`)) {
        return true;
      }
    }
    return false;
  }

  async function markPeerPart1({ channelId, messageId, emoji, requestId, code = null }) {
    const key = `${channelId}:${messageId}:${normalizeEmoji(emoji)}`;
    if (placedPeerMarks.has(key)) return true;
    const settled = await peerChannel.markMessage(channelId, messageId, emoji, requestId);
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

  async function markPeerFailed(exchange) {
    if (!exchange.peer_channel_id) return;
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

  async function checkBeforeExpiry(exchange) {
    let expiryReason = null;
    const table = getTable?.() ?? null;
    const peer = table?.peers?.get(exchange.to.machine) ?? null;
    if (exchange.peer_channel_id && peer?.bot_user_id) {
      let readResult = { ok: false, failureDetail: "pre-expiry Peer Channel read failed" };
      try {
        readResult = await withDeadline(null, () => peerChannel.readExchangeBeforeExpiry({
          channelId: exchange.peer_channel_id,
          part1MessageId: exchange.peer_post_parts[0].message_id,
          requestId: exchange.request_id,
          peerLabel: exchange.to.machine,
          peerBotId: peer.bot_user_id,
          shouldCheckMarks: () => !isClosed() && exchange.state === "open" && !exchange.pending_fail_reason,
        }));
      } catch (error) {
        log?.(`peer_pre_expiry_read_failed id=${exchange.request_id} error=${error.message}`);
        readResult = { ok: false, failureDetail: error.message };
      }
      if (isClosed() || exchange.state !== "open" || exchange.pending_fail_reason) return { action: "abort" };
      if (!readResult?.ok) {
        const retryDeadlineMs = Math.max(
          exchange.expires_at_ms + 1,
          exchange.expires_at_ms + peerExpiryRetryWindowMs(),
        );
        const nowMs = lifecycle.exchangeNowMs(exchange);
        if (nowMs < retryDeadlineMs) {
          const delayMs = Math.min(lifecycle.expiryRetryDelayMs(), (retryDeadlineMs - nowMs) + 1);
          lifecycle.scheduleExpiry(exchange, delayMs, { retry: true });
          return { action: "retry" };
        }
        const detail = readResult?.failureDetail || "Peer Channel read failed";
        expiryReason = `Peer Channel pre-expiry read retry window elapsed (${detail})`;
      } else if (readResult?.reason) {
        expiryReason = readResult.reason;
      }
    }
    if (isClosed() || exchange.state !== "open" || exchange.pending_fail_reason) return { action: "abort" };
    return { action: "expire", reason: expiryReason };
  }

  function getOpenOutboundPeerRequests(peerChannelId) {
    const table = getTable?.() ?? null;
    const ownBotId = context.bot?.id ?? context.discord?.client?.user?.id ?? null;
    const list = [];
    for (const exchange of exchanges.values()) {
      if (exchange.state !== "open" || exchange.pending_fail_reason) continue;
      if (!isPeerOutbound(exchange) || exchange.peer_channel_id !== peerChannelId) continue;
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
        isStillOpen: () => !isClosed() && exchange.state === "open" && !exchange.pending_fail_reason,
      });
    }
    return list;
  }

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
      if (isClosed() || exchange.state !== "open") return;
      exchange.peer_expiry_fixed = true;
      exchange.expires_at = expiresAt;
      exchange.expires_at_ms = expiresAtMs;
      lifecycle.scheduleExpiry(exchange);
    };

    const existingPart1 = exchange.peer_post_parts[0];
    if (existingPart1?.message_id && !exchange.peer_expiry_fixed) {
      let ts = existingPart1.timestamp;
      if (!ts && exchange.peer_channel_id) {
        ts = await peerChannel.fetchMessageTimestamp?.(exchange.peer_channel_id, existingPart1.message_id);
        if (ts) existingPart1.timestamp = ts;
      }
      if (ts) {
        await recordPeerPart1Expiry({ messageId: existingPart1.message_id, timestamp: ts });
      }
    }

    const result = await peerChannel.postRequest(exchange, {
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
      if (result.permanent) await lifecycle.failRequest(exchange, result.reason);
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

  function isKnownPeerRequest({ messageId }) {
    return Boolean(messageId && seenPeerMessageIds.has(messageId));
  }

  async function resolveInboundPeerTarget(targetRoute, threadSpec) {
    if (!threadSpec) {
      const to = records.conversationOf(targetRoute);
      return { ok: true, to, targetListener: findListener(to), archived: false };
    }
    if (isId(threadSpec)) {
      const byId = await fetchChannel(threadSpec);
      if (records.isProjectPublicThread(byId, targetRoute)) {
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
    if (isClosed() || exchange.state !== "open") return;

    const senderUrl = senderPost?.channel_id && senderPost?.message_id
      ? messageLink(guildId, senderPost.channel_id, senderPost.message_id)
      : undefined;
    const target = await records.postRequestReceiverSide(exchange, { guildId, senderUrl });
    if (!target.ok) return;

    await records.deliverRequestReceiverSide(exchange, { post: target.post });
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
    const extraPart1Ids = extraPart1MessageIds.filter((id) => id && id !== part1MessageId);
    const markIds = [part1MessageId, ...extraPart1Ids];
    const seenIds = [...partMessageIds, ...extraPart1Ids];
    return async ({ code, emoji, message, to = null, recordPair = true }) => {
      try {
        await lifecycle.recordRefusal({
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
          peerExtraPart1Ids: extraPart1Ids,
          peerPartMessageIds: partMessageIds,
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

  async function openInboundPeerRequest(entry, {
    checkUncertainty = false,
    beforeAccept = null,
    beforeResolveTarget = null,
    deferUnknownThread = null,
  } = {}) {
    if (isClosed()) return { done: true, handled: true };
    const {
      peerChannelId,
      fromMachine,
      requestId,
      part1MessageId,
      extraPart1MessageIds = [],
      part1TimestampMs,
      partMessageIds = [part1MessageId],
      from: rawFrom,
      target: rawTarget,
      timeoutMinutes,
    } = entry;

    if (seenPeerMessageIds.has(part1MessageId) || pendingSettleRequests.has(part1MessageId)) {
      return { done: true, handled: true };
    }

    const cappedTimeoutMinutes = Math.min(timeoutMinutes, MAX_TIMEOUT_MINUTES);
    const expiresAtMs = part1TimestampMs + cappedTimeoutMinutes * minuteMs();
    await peerChannel.ensureClockFresh({
      messageTimestampMs: part1TimestampMs,
      expiresAtMs,
      checkUncertainty,
    });
    if (peerChannel.discordNowMs() > expiresAtMs) {
      return { done: true, handled: true };
    }

    const from = peerConversation(rawFrom, fromMachine);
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

    const replayPriorRefusal = async () => {
      const priorDecision = seenPeerRequests.get(peerRequestKey(fromMachine, requestId));
      if (priorDecision?.outcome !== "refused" || exchanges.has(requestId)) return false;
      if (ledger.error() !== null) {
        log?.(`peer_request_skipped_ledger_unavailable id=${requestId} from=${fromMachine}:${rawFrom.project}`);
        return true;
      }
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
      return true;
    };

    if (beforeAccept) {
      const early = await beforeAccept({
        cappedTimeoutMinutes,
        expiresAtMs,
        from,
        targetLabel,
        idempotencyKey,
        refuseInbound,
        replayPriorRefusal,
      });
      if (early) return early;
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
      return { done: true, handled: true };
    }

    beforeResolveTarget?.({ expiresAtMs });

    const resolvedTarget = await resolveInboundPeerTarget(targetRoute, rawTarget.thread);
    if (!resolvedTarget.ok) {
      if (resolvedTarget.code === "unknown_target" && rawTarget.thread && deferUnknownThread) {
        const deferred = deferUnknownThread({ expiresAtMs });
        if (deferred) return deferred;
      }
      await refuseInbound({
        code: resolvedTarget.code,
        emoji: resolvedTarget.emoji,
        message: resolvedTarget.message,
      });
      return { done: true, handled: true };
    }

    return {
      done: false,
      table,
      targetRoute,
      resolvedTarget,
      cappedTimeoutMinutes,
      expiresAtMs,
      from,
      targetLabel,
      idempotencyKey,
      refuseInbound,
    };
  }

  async function markDuplicateInboundPeerRequest(existingExchange, {
    peerChannelId,
    fromMachine,
    requestId,
    part1MessageId,
    extraPart1MessageIds = [],
    part1TimestampMs,
    partMessageIds = [part1MessageId],
  }) {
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
    const alreadyExpired = existingExchange.state === "expired"
      || (
        existingExchange.state === "open"
        && Number.isFinite(existingExchange.expires_at_ms)
        && part1TimestampMs > existingExchange.expires_at_ms
      );
    for (const messageId of duplicatePart1Ids) {
      if (alreadyExpired) {
        await markPeerPart1({
          channelId: peerChannelId,
          messageId,
          emoji: PEER_MARK_FAILED,
          requestId,
          code: "request_failed",
        });
        continue;
      }
      if (messageId && messageId !== existingExchange.peer_message_id) {
        existingExchange.peer_extra_part1_ids?.add(messageId);
      }
      await markPeerPart1({
        channelId: peerChannelId,
        messageId,
        emoji: PEER_MARK_TAKEN,
        requestId,
      });
      if (!isClosed() && existingExchange.state === "failed") {
        await markPeerPart1({
          channelId: peerChannelId,
          messageId,
          emoji: PEER_MARK_FAILED,
          requestId,
          code: "request_failed",
        });
      }
    }
  }

  async function handleInboundPeerRequestPart1(part1) {
    if (isClosed()) return true;
    const {
      fromMachine,
      requestId,
      from: rawFrom,
      target: rawTarget,
      chars,
      sha256,
      bodyPrefix,
    } = part1;
    const opened = await openInboundPeerRequest(part1, {
      beforeAccept: async ({ replayPriorRefusal }) => {
        const existingExchange = exchanges.get(requestId);
        if (existingExchange && isSameInboundPeerRequestPart1(existingExchange, {
          fromMachine,
          from: rawFrom,
          targetProject: rawTarget.project,
          targetThread: rawTarget.thread ?? null,
          chars,
          sha256,
          bodyPrefix,
        })) {
          if (ledger.error() !== null) {
            log?.(`peer_request_skipped_ledger_unavailable id=${requestId} from=${fromMachine}:${rawFrom.project}`);
            return { done: true, handled: true };
          }
          await markDuplicateInboundPeerRequest(existingExchange, {
            peerChannelId: part1.peerChannelId,
            fromMachine,
            requestId,
            part1MessageId: part1.part1MessageId,
            extraPart1MessageIds: part1.extraPart1MessageIds ?? [],
            part1TimestampMs: part1.part1TimestampMs,
            partMessageIds: [part1.part1MessageId],
          });
          return { done: true, handled: true };
        }

        if (await replayPriorRefusal()) return { done: true, handled: true };

        const table = getTable?.() ?? null;
        const limits = table?.agentMessageLimits ?? DEFAULT_LIMITS;
        if (typeof chars !== "number" || chars <= limits.max_characters) return { done: true, handled: false };
        if (typeof part1.bodyLength === "number" && part1.bodyLength > chars) return { done: true, handled: false };

        if (ledger.error() !== null) {
          log?.(`peer_request_skipped_ledger_unavailable id=${requestId} from=${fromMachine}:${rawFrom.project}`);
          return { done: true, handled: true };
        }
        return null;
      },
      deferUnknownThread: () => (
        part1.fromStartupCatchUp
        && startupSettleDeadlineMs !== null
        && Date.now() < startupSettleDeadlineMs
          ? { done: true, handled: false }
          : null
      ),
    });
    if (opened.done) return opened.handled;

    const limits = opened.table?.agentMessageLimits ?? DEFAULT_LIMITS;
    await opened.refuseInbound({
      code: "text_too_long",
      emoji: PEER_MARK_TEXT_TOO_LONG,
      message: `text exceeds max_characters limit (${limits.max_characters})`,
      to: opened.resolvedTarget.to,
    });
    return true;
  }

  async function handleInboundPeerRequest(inbound) {
    if (isClosed()) return;
    const {
      peerChannelId,
      fromMachine,
      requestId,
      part1MessageId,
      extraPart1MessageIds = [],
      part1Timestamp,
      partMessageIds,
      from: rawFrom,
      target: rawTarget,
      depth,
      chars,
      sha256,
      senderPost,
      text,
    } = inbound;

    let effectiveSettleDeadlineMs = null;
    let canDeferForSettle = () => false;
    const opened = await openInboundPeerRequest(inbound, {
      checkUncertainty: true,
      beforeAccept: async ({ refuseInbound, replayPriorRefusal }) => {
        if (ledger.error() !== null) {
          log?.(`peer_request_skipped_ledger_unavailable id=${requestId} from=${fromMachine}:${rawFrom.project}`);
          return { done: true };
        }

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
          return { done: true };
        }

        const existingExchange = exchanges.get(requestId);
        if (existingExchange && isSameInboundPeerRequest(existingExchange, {
          fromMachine,
          from: rawFrom,
          targetProject: rawTarget.project,
          targetThread: rawTarget.thread ?? null,
          text,
        })) {
          await markDuplicateInboundPeerRequest(existingExchange, {
            peerChannelId,
            fromMachine,
            requestId,
            part1MessageId,
            extraPart1MessageIds,
            part1TimestampMs: inbound.part1TimestampMs,
            partMessageIds,
          });
          return { done: true };
        }

        if (await replayPriorRefusal()) return { done: true };
        return null;
      },
      beforeResolveTarget: ({ expiresAtMs }) => {
        effectiveSettleDeadlineMs = inbound.fromStartupCatchUp
          ? (inbound.settleDeadlineMs ?? startupSettleDeadlineMs ?? (Date.now() + peerSettleDelayMs()))
          : null;
        canDeferForSettle = () => Boolean(
          effectiveSettleDeadlineMs !== null
          && Date.now() < effectiveSettleDeadlineMs
          && peerChannel.discordNowMs() <= expiresAtMs,
        );
      },
      deferUnknownThread: ({ expiresAtMs }) => {
        if (!canDeferForSettle()) return null;
        deferInboundPeerRequestForSettle(inbound, expiresAtMs, effectiveSettleDeadlineMs);
        return { done: true };
      },
    });
    if (opened.done) return;

    const {
      table,
      targetRoute,
      resolvedTarget,
      cappedTimeoutMinutes,
      expiresAtMs,
      from,
      idempotencyKey,
      refuseInbound,
    } = opened;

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
    if (!records.isCapableListener(targetListener)) {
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
    const extraPart1Ids = extraPart1MessageIds.filter((id) => id && id !== part1MessageId);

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
        ...(extraPart1Ids.length > 0 ? { peer_extra_part1_ids: extraPart1Ids } : {}),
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
      messageIds: [...partMessageIds, ...extraPart1Ids],
      outcome: "taken",
    });

    const exchange = lifecycle.newExchange({
      request_id: requestId,
      request_delivery_id: requestDeliveryId,
      from,
      to,
      to_channel_id: targetRoute.channel_id,
      to_launch: toLaunch,
      from_machine: fromMachine,
      to_machine: table?.machineLabel ?? null,
      peer_channel_id: peerChannelId,
      peer_message_id: part1MessageId,
      peer_extra_part1_ids: new Set(extraPart1Ids),
      peer_part1_timestamp: part1Timestamp,
      sender_post_ref: senderPost,
      target_thread: rawTarget.thread ?? null,
      timeout_minutes: cappedTimeoutMinutes,
      peer_expiry_fixed: true,
      text,
      ts: nowIso,
      depth,
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
    });
    exchanges.set(requestId, exchange);

    const guildId = table?.guildId ?? null;
    exchange.postReady = withDeadline(null, () => publishInboundPeerRequest(exchange, {
      guildId,
      senderPost,
    })).catch(error => log?.(`peer_request_publish_failed id=${requestId} error=${error.message}`));
    lifecycle.scheduleExpiry(exchange);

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
    if (isClosed()) return;

    const replierUrl = replyPost?.channel_id && replyPost?.message_id
      ? messageLink(guildId, replyPost.channel_id, replyPost.message_id)
      : undefined;
    const asker = await records.postReplyAskerSide(exchange, { guildId, from, text, replierUrl });

    await records.markRequestSide(exchange, "sender", MARK_REPLIED);

    if (exchange.sender_post && requestPost?.channel_id && requestPost?.message_id) {
      const senderRoute = records.routeForConversation(table, exchange.from, exchange.from_channel_id);
      const initialHeader = formatRecordHeader({
        kind: "request",
        direction: "to",
        label: formatConversationLabel(exchange.to),
        requestId: exchange.request_id,
      });
      const firstChunk = formatRecordChunks(initialHeader, exchange.text, {
        reserveHeaderChars: linkSuffixReserve(guildId, exchange.peer_channel_id),
      })[0];
      await records.linkRequestSenderSide(exchange, {
        senderRoute,
        senderPost: { ...exchange.sender_post, secret: null, firstChunk },
        counterpartUrl: messageLink(guildId, requestPost.channel_id, requestPost.message_id),
      });
    }

    if (deliverReply) {
      await records.deliverReplyAskerSide(exchange, { from, text, ts, post: asker.post });
    }
  }

  async function handleInboundPeerReply(inbound) {
    if (isClosed()) return;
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

    await lifecycle.waitForPostReady(exchange, lifecycle.recoveryReadyWaitMs());
    if (isClosed()) return;

    let accepted = null;
    await lifecycle.withExchangeLock(exchange, async () => {
      if (isClosed() || exchange.state !== "open" || exchange.to?.machine !== fromMachine) return;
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

      const from = peerConversation(rawFrom, fromMachine);
      const senderListener = findListener(exchange.from);
      const deliveredToLive = Boolean(
        records.isCapableListener(senderListener) && senderListener.keyFingerprint === exchange.from_launch,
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

      lifecycle.clearExpiry(exchange);
      lifecycle.clearFailRetry(exchange);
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

    if (!accepted || isClosed()) return;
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
      timer = trackTimeout(resolve, lifecycle.recoveryReadyWaitMs());
    });
    try {
      await Promise.race([Promise.all(pending), timedOut]);
    } finally {
      clearTrackedTimeout(timer);
    }
  }

  async function handleInboundPeerReaction({ peerChannelId, fromMachine, messageId, emoji }) {
    if (isClosed()) return;
    const isTakenMark = normalizeEmoji(emoji) === normalizeEmoji(PEER_MARK_TAKEN);
    const refusalCode = isTakenMark ? null : refusalCodeForPeerMark(emoji);
    if (!isTakenMark && !refusalCode) return;

    let exchange = findOutboundPeerExchangeByPart1({ peerChannelId, fromMachine, messageId });
    if (!exchange) {
      await waitForPendingPeerPart1(fromMachine, peerChannelId);
      if (isClosed()) return;
      exchange = findOutboundPeerExchangeByPart1({ peerChannelId, fromMachine, messageId });
    }
    if (!exchange || exchange.state !== "open") return;

    if (ledger.error() !== null) {
      log?.(`peer_mark_skipped_ledger_unavailable id=${exchange.request_id} from=${fromMachine} code=${refusalCode ?? "taken"}`);
      return;
    }

    if (isTakenMark) {
      const updated = await lifecycle.withExchangeLock(exchange, async () => {
        if (isClosed() || exchange.state !== "open" || exchange.to?.machine !== fromMachine) return false;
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
    const failed = await lifecycle.withExchangeLock(exchange, async () => {
      if (isClosed() || exchange.state !== "open" || exchange.to?.machine !== fromMachine) return false;
      await appendBestEffort({
        type: "peer_mark",
        request_id: exchange.request_id,
        channel_id: peerChannelId,
        message_id: messageId,
        emoji,
        direction: "received",
        code: refusalCode,
      });
      return lifecycle.transitionToFailed(exchange, reason, { bestEffort: true, code: refusalCode });
    });
    if (!failed || isClosed()) return;

    await withDeadline(null, () => lifecycle.notifyFailed(exchange, reason, { code: refusalCode }));
    log?.(`peer_request_refused id=${exchange.request_id} by=${fromMachine} code=${refusalCode}`);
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
    await peerChannel.ensureClockFresh();
    if (isClosed()) return { ok: false, closed: true };

    const ownMachine = table?.machineLabel ?? exchange.to_machine;
    const replier = await withDeadline(null, () => records.postReplyReplierSide(exchange, {
      guildId,
      replierRoute,
      from,
      text: replyText,
      contextPct,
      linkChannelId: exchange.peer_channel_id,
    }));
    if (isClosed()) return { ok: false, closed: true };

    const peerResult = await withDeadline(null, () => peerChannel.postReply(exchange, {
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
    if (isClosed()) return { ok: false, closed: true };

    const isLate = !peerResult.ok
      ? Boolean(peerResult.expired)
      : (!Number.isFinite(peerResult.lastPartTimestampMs) || peerResult.lastPartTimestampMs > exchange.expires_at_ms);

    if (isLate) {
      if (exchange.state !== "expired") {
        await lifecycle.transitionToExpired(exchange, { bestEffort: true });
      }
      await withDeadline(null, async () => {
        await records.markRequestSide(exchange, "receiver", MARK_FAILED);
        await records.markReplySide(exchange, "sender", MARK_FAILED);
      });
      const message = `request ${exchange.request_id} has expired`;
      lifecycle.cacheReplyIdempotency(from, fromLaunch, idempotencyKey, {
        at_ms: Date.now(),
        ok: false,
        code: "request_expired",
        message,
      });
      await lifecycle.recordRefusal({
        op: "agent_reply", from, to: exchange.from, requestId: exchange.request_id,
        code: "request_expired", message, fromLaunch, idempotencyKey,
      }).catch(error => log?.(`peer_reply_refusal_ledger_failed id=${exchange.request_id} error=${error.message}`));
      return { ok: false, code: "request_expired", message };
    }

    if (!peerResult.ok) {
      const reason = peerResult.reason ?? "Peer Channel reply post failed";
      if (exchange.state !== "failed") {
        await lifecycle.transitionToFailed(exchange, reason, { bestEffort: true });
      }
      await withDeadline(null, () => lifecycle.notifyFailed(exchange, reason));
      const message = `request ${exchange.request_id} failed: ${reason}`;
      lifecycle.cacheReplyIdempotency(from, fromLaunch, idempotencyKey, {
        at_ms: Date.now(),
        ok: false,
        code: "request_failed",
        message,
      });
      await lifecycle.recordRefusal({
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
    lifecycle.cacheReplyIdempotency(from, fromLaunch, idempotencyKey, {
      at_ms: Date.now(),
      ok: true,
      result: { ...result },
    });

    await withDeadline(null, async () => {
      await records.linkReplyReplierSide(exchange, {
        from,
        replierRoute,
        replierPost: replier.post,
        counterpartUrl: messageLink(guildId, peerResult.channel_id, peerResult.message_id),
      });
      await records.markRequestSide(exchange, "receiver", MARK_REPLIED);
    });

    log?.(`agent_reply id=${exchange.request_id} from=${from.project} to=${exchange.from.machine}:${exchange.from.project} peer=true`);
    return { ok: true, result };
  }

  async function recoverOutboundPeerRequest(exchange, table) {
    await peerChannel.ensureClockFresh();
    if (isClosed()) return;
    if (!exchange.from_machine) exchange.from_machine = table?.machineLabel ?? null;
    if (!exchange.peer_channel_id) exchange.peer_channel_id = table?.peerChannelId ?? null;
    if (!exchange.peer_post_parts[0]?.message_id && !exchange.peer_part1_ready) {
      let resolvePart1 = null;
      exchange.peer_part1_ready = new Promise(resolve => { resolvePart1 = resolve; });
      exchange.resolve_peer_part1 = resolvePart1;
    }
    const senderRoute = records.routeForConversation(table, exchange.from, exchange.from_channel_id);
    try {
      await withDeadline(null, () => records.publishRequest(exchange, {
        guildId: table?.guildId ?? null,
        senderRoute,
        contextPct: exchange.context_pct,
        targetSide: peerRequestTargetSide,
      }));
    } finally {
      exchange.resolve_peer_part1?.();
    }
  }

  async function recoverInboundPeerRequest(exchange, table) {
    await peerChannel.ensureClockFresh();
    if (isClosed()) return;
    await withDeadline(null, () => publishInboundPeerRequest(exchange, {
      guildId: table?.guildId ?? null,
      senderPost: exchange.sender_post_ref ?? null,
    }));
  }

  async function recoverOutboundPeerReply(exchange, table) {
    const { from, text, ts, contextPct } = exchange.reply_info;
    await lifecycle.withExchangeLock(exchange, async () => {
      if (isClosed() || exchange.state !== "replied" || !exchange.reply_info) return;
      if (
        exchange.reply_sender_post_done
        && exchange.peer_reply_post_done
        && (!exchange.reply_sender_post || exchange.reply_sender_post_linked_url)
        && (!exchange.receiver_post || exchange.marks.has(`receiver:${MARK_REPLIED}`))
      ) {
        return;
      }
      const currentTable = getTable?.() ?? table;
      const replierRoute = records.routeForConversation(currentTable, from, exchange.to_channel_id);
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
  }

  async function recoverInboundPeerReply(exchange, table) {
    const { from, text, ts } = exchange.reply_info;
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
  }

  function onPeerMarkLedgerRecord(record, exchange) {
    if (record.direction === "placed") {
      placedPeerMarks.add(`${record.channel_id}:${record.message_id}:${normalizeEmoji(record.emoji)}`);
      if (exchange) {
        exchange.marks.add(`peer:${record.emoji}`);
        if (
          isPeerInbound(exchange)
          && record.channel_id === exchange.peer_channel_id
          && record.message_id
          && record.message_id !== exchange.peer_message_id
        ) {
          seenPeerMessageIds.add(record.message_id);
          if (normalizeEmoji(record.emoji) === normalizeEmoji(PEER_MARK_TAKEN)) {
            exchange.peer_extra_part1_ids?.add(record.message_id);
          }
        }
      }
    } else if (record.direction === "received" && exchange) {
      if (record.code) {
        exchange.received_peer_refusal = { code: record.code };
        if (isPeerOutbound(exchange)) exchange.peer_state = record.code;
      } else if (normalizeEmoji(record.emoji) === normalizeEmoji(PEER_MARK_TAKEN)) {
        if (exchange.peer_state === "not seen") exchange.peer_state = "received";
      }
    }
  }

  function close() {
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    for (const entry of pendingSettleRequests.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingSettleRequests.clear();
  }

  peerChannel.setHandlers?.({
    onRequest: handleInboundPeerRequest,
    onRequestPart1: handleInboundPeerRequestPart1,
    onReply: handleInboundPeerReply,
    onReaction: handleInboundPeerReaction,
    onClockUpdated: lifecycle.onClockUpdated,
    onCatchUpFinished: lifecycle.onCatchUpFinished,
    getOpenOutboundPeerRequests,
    isKnownRequest: isKnownPeerRequest,
    isKnownReply: isKnownPeerReply,
  });

  return {
    peerRequestTargetSide,
    reschedulePendingSettleRequests,
    wakePendingSettleForListener,
    hasPlacedPeerMark,
    needsInboundPeerTakenMark,
    needsPeerFailedMark,
    markPeerPart1,
    markPeerFailed,
    checkBeforeExpiry,
    recordSeenPeer,
    recordSeenPeerReply,
    finishOutboundPeerReply,
    recoverOutboundPeerRequest,
    recoverInboundPeerRequest,
    recoverOutboundPeerReply,
    recoverInboundPeerReply,
    onPeerMarkLedgerRecord,
    close,
  };
}

module.exports = {
  createPeerExchanges,
  isPeerInbound,
  isPeerOutbound,
  peerConversation,
  peerExpiryGuardMs,
  peerExpiryRetryWindowMs,
  peerPart1MessageIds,
  peerReplyResult,
  peerSettleDelayMs,
};
