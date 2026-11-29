"use strict";

// Peer Channel owner (ADR 0010): posts and receives Agent Requests (and later
// replies, marks, and catch-up) in the shared Discord Peer Channel.
const { DiscordError, discordRequest, withDeadline } = require("../discord-rest.js");
const { peerLabelForBot } = require("../registry.js");
const {
  formatPeerReplyParts,
  formatPeerRequestParts,
  isValidReplyEnvelope,
  isValidRequestEnvelope,
  parsePeerMessage,
} = require("./envelope.js");

const ALLOWED_MENTIONS = Object.freeze({ parse: [] });
const DEFAULT_MINUTE_MS = 60000;
const MAX_TIMEOUT_MINUTES = 120;
const MIN_RETRY_MS = 25;
const INITIAL_RETRY_CAP_MS = 250;
const MAX_RETRY_CAP_MS = 15000;
const PEER_MARK_TAKEN = "📥";
const PEER_MARK_NOT_ACCEPTED = "🚫";
const PEER_MARK_UNKNOWN_TARGET = "❓";
const PEER_MARK_AMBIGUOUS_TARGET = "🔀";
const PEER_MARK_TARGET_OFFLINE = "💤";
const PEER_MARK_TARGET_CLOSED = "🔒";
const PEER_MARK_TEXT_TOO_LONG = "📏";
const PEER_MARK_DEPTH_EXCEEDED = "🪜";
const PEER_MARK_FAILED = "⚠️";

const normalizeEmoji = emoji => emoji.replace(/[\ufe0e\ufe0f]/g, "");

const PEER_REFUSAL_MARKS = new Map([
  [normalizeEmoji(PEER_MARK_NOT_ACCEPTED), "not_accepted"],
  [normalizeEmoji(PEER_MARK_UNKNOWN_TARGET), "unknown_target"],
  [normalizeEmoji(PEER_MARK_AMBIGUOUS_TARGET), "ambiguous_target"],
  [normalizeEmoji(PEER_MARK_TARGET_OFFLINE), "target_offline"],
  [normalizeEmoji(PEER_MARK_TARGET_CLOSED), "target_closed"],
  [normalizeEmoji(PEER_MARK_TEXT_TOO_LONG), "text_too_long"],
  [normalizeEmoji(PEER_MARK_DEPTH_EXCEEDED), "depth_exceeded"],
  [normalizeEmoji(PEER_MARK_FAILED), "request_failed"],
]);

function refusalCodeForPeerMark(emoji) {
  if (typeof emoji !== "string" || !emoji) return null;
  return PEER_REFUSAL_MARKS.get(normalizeEmoji(emoji)) ?? null;
}

function readMinuteMs(env = process.env) {
  const raw = env.CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS;
  const value = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value > 0 ? value : DEFAULT_MINUTE_MS;
}

// Discord 4xx (except 408 Request Timeout and 429 Too Many Requests) is a
// permanent refusal (e.g., 404 Unknown Channel, 403 Missing Permissions).
function isPermanentDiscordFailure(error) {
  return error instanceof DiscordError
    && error.status >= 400
    && error.status < 500
    && error.status !== 408
    && error.status !== 429;
}

function extractTimestampMs(message) {
  if (typeof message?.createdTimestamp === "number" && Number.isFinite(message.createdTimestamp)) {
    return message.createdTimestamp;
  }
  if (typeof message?.timestamp === "string") {
    const parsed = Date.parse(message.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function createPeerChannel({ context, getTable = null, log }) {
  const pendingTimers = new Set();
  // Serialized inbound queue for every Peer Channel message and reaction.
  let inboundQueue = Promise.resolve();
  // Multi-part assembly buffer keyed by `${fromMachine}:${kind}:${id}`.
  const assemblies = new Map();
  let handlers = {
    onRequest: null,
    onRequestPart1: null,
    onReply: null,
    onReaction: null,
    isKnownRequest: null,
    isKnownReply: null,
  };
  let closed = false;

  function setHandlers(nextHandlers = {}) {
    handlers = { ...handlers, ...nextHandlers };
  }

  function pruneAssemblies(now) {
    const maxAgeMs = MAX_TIMEOUT_MINUTES * readMinuteMs();
    for (const [key, entry] of assemblies) {
      if (entry.expiresAtMs !== null && now >= entry.expiresAtMs) {
        assemblies.delete(key);
      } else if (now - entry.createdAtMs > maxAgeMs) {
        assemblies.delete(key);
      }
    }
  }

  function enqueueInbound(task) {
    const run = inboundQueue.then(() => {
      if (closed) return;
      return task();
    });
    inboundQueue = run.catch(error => {
      log?.(`peer_channel_inbound_failed error=${error.message}`);
    });
    return run;
  }

  async function markMessage(channelId, messageId, emoji, requestId) {
    try {
      await withDeadline(null, () => discordRequest(
        "PUT",
        `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
        { token: context.token },
      ));
      return true;
    } catch (error) {
      if (error instanceof DiscordError && error.status === 404) return true;
      log?.(`peer_channel_mark_failed id=${requestId ?? "-"} channel=${channelId} message=${messageId} emoji=${emoji} error=${error.message}`);
      return false;
    }
  }

  function buildAssembledRequest(entry, senderPeerLabel, peerChannelId) {
    const envelope = entry.envelope;
    const total = envelope.parts;
    const bodies = [];
    const partMessageIds = [];
    for (let part = 1; part <= total; part += 1) {
      const piece = entry.parts.get(part);
      if (!piece) return null;
      bodies.push(piece.body);
      partMessageIds.push(piece.messageId);
    }
    return {
      peerChannelId,
      fromMachine: senderPeerLabel,
      toMachine: envelope.to_machine,
      requestId: envelope.id,
      part1MessageId: entry.part1MessageId,
      part1TimestampMs: entry.part1TimestampMs,
      part1Timestamp: new Date(entry.part1TimestampMs).toISOString(),
      partMessageIds,
      from: envelope.from,
      target: envelope.target,
      depth: envelope.depth,
      timeoutMinutes: envelope.timeout_minutes,
      chars: envelope.chars,
      sha256: envelope.sha256,
      senderPost: envelope.sender_post ?? null,
      text: bodies.join(""),
    };
  }

  function buildAssembledReply(entry, senderPeerLabel, peerChannelId) {
    const envelope = entry.envelope;
    const total = envelope.parts;
    const bodies = [];
    const partMessageIds = [];
    let lastPartTimestampMs = NaN;
    for (let part = 1; part <= total; part += 1) {
      const piece = entry.parts.get(part);
      if (!piece) return null;
      bodies.push(piece.body);
      partMessageIds.push(piece.messageId);
      if (part === total) lastPartTimestampMs = piece.timestampMs;
    }
    if (!Number.isFinite(lastPartTimestampMs)) return null;
    return {
      peerChannelId,
      fromMachine: senderPeerLabel,
      toMachine: envelope.to_machine,
      requestId: envelope.id,
      part1MessageId: entry.part1MessageId,
      part1TimestampMs: entry.part1TimestampMs,
      part1Timestamp: new Date(entry.part1TimestampMs).toISOString(),
      lastPartTimestampMs,
      lastPartTimestamp: new Date(lastPartTimestampMs).toISOString(),
      partMessageIds,
      from: envelope.from,
      chars: envelope.chars,
      sha256: envelope.sha256,
      requestPost: envelope.request_post ?? null,
      replyPost: envelope.reply_post ?? null,
      text: bodies.join(""),
    };
  }

  async function processInboundMessage(message) {
    if (closed || !message) return;
    const table = getTable?.() ?? null;
    if (!table?.peerChannelId || !table?.machineLabel) return;
    const channelId = String(message.channelId ?? message.channel_id ?? message.channel?.id ?? "");
    if (channelId !== table.peerChannelId) return;

    // Trust checks: unedited, Discord default type 0, non-webhook, bot authored by a recorded peer.
    if (message.editedTimestamp != null || message.edited_timestamp != null) return;
    if (message.type !== 0) return;
    if (message.webhookId || message.webhook_id) return;
    if (message.author?.bot !== true) return;

    const ownBotId = context.bot?.id ?? context.discord?.client?.user?.id ?? null;
    const senderPeerLabel = peerLabelForBot(table, message.author?.id, ownBotId);
    if (!senderPeerLabel) return;

    const messageId = message.id ? String(message.id) : "";
    if (!messageId) return;

    const parsed = parsePeerMessage(message.content);
    if (!parsed) return;

    const now = Date.now();
    pruneAssemblies(now);

    if (!parsed.continuation) {
      const { envelope, body } = parsed;
      if (envelope.kind === "request") {
        if (!isValidRequestEnvelope(envelope)) return;
        if (envelope.from_machine !== senderPeerLabel) return;
        if (envelope.to_machine !== table.machineLabel) return;

        const part1TimestampMs = extractTimestampMs(message);
        if (!Number.isFinite(part1TimestampMs)) return;

        if (handlers.isKnownRequest?.({ fromMachine: senderPeerLabel, requestId: envelope.id, messageId })) {
          return;
        }

        if (envelope.parts === 1) {
          await handlers.onRequest?.({
            peerChannelId: channelId,
            fromMachine: senderPeerLabel,
            toMachine: envelope.to_machine,
            requestId: envelope.id,
            part1MessageId: messageId,
            part1TimestampMs,
            part1Timestamp: new Date(part1TimestampMs).toISOString(),
            partMessageIds: [messageId],
            from: envelope.from,
            target: envelope.target,
            depth: envelope.depth,
            timeoutMinutes: envelope.timeout_minutes,
            chars: envelope.chars,
            sha256: envelope.sha256,
            senderPost: envelope.sender_post ?? null,
            text: body,
          });
          return;
        }

        const earlyHandled = await handlers.onRequestPart1?.({
          peerChannelId: channelId,
          fromMachine: senderPeerLabel,
          toMachine: envelope.to_machine,
          requestId: envelope.id,
          part1MessageId: messageId,
          part1TimestampMs,
          part1Timestamp: new Date(part1TimestampMs).toISOString(),
          from: envelope.from,
          target: envelope.target,
          depth: envelope.depth,
          timeoutMinutes: envelope.timeout_minutes,
          chars: envelope.chars,
          parts: envelope.parts,
        });
        const key = `${senderPeerLabel}:request:${envelope.id}`;
        if (earlyHandled) {
          assemblies.delete(key);
          return;
        }

        let entry = assemblies.get(key);
        if (!entry) {
          entry = { createdAtMs: now, expiresAtMs: null, envelope: null, part1MessageId: null, part1TimestampMs: null, parts: new Map() };
          assemblies.set(key, entry);
        }
        if (!entry.envelope) {
          const cappedTimeout = Math.min(envelope.timeout_minutes, MAX_TIMEOUT_MINUTES);
          entry.envelope = envelope;
          entry.part1MessageId = messageId;
          entry.part1TimestampMs = part1TimestampMs;
          entry.expiresAtMs = part1TimestampMs + cappedTimeout * readMinuteMs();
          entry.parts.set(1, { messageId, body, timestampMs: part1TimestampMs });
          // Drop any waiting continuation parts whose total disagrees with part 1.
          for (const [partNum, piece] of [...entry.parts.entries()]) {
            if (partNum !== 1 && piece.total !== envelope.parts) entry.parts.delete(partNum);
          }
        }
        const assembled = buildAssembledRequest(entry, senderPeerLabel, channelId);
        if (assembled) {
          assemblies.delete(key);
          await handlers.onRequest?.(assembled);
        }
        return;
      }

      if (envelope.kind === "reply") {
        if (!isValidReplyEnvelope(envelope)) return;
        if (envelope.from_machine !== senderPeerLabel) return;
        if (envelope.to_machine !== table.machineLabel) return;

        const part1TimestampMs = extractTimestampMs(message);
        if (!Number.isFinite(part1TimestampMs)) return;

        if (handlers.isKnownReply?.({ fromMachine: senderPeerLabel, requestId: envelope.id, messageId })) {
          return;
        }

        if (envelope.parts === 1) {
          await handlers.onReply?.({
            peerChannelId: channelId,
            fromMachine: senderPeerLabel,
            toMachine: envelope.to_machine,
            requestId: envelope.id,
            part1MessageId: messageId,
            part1TimestampMs,
            part1Timestamp: new Date(part1TimestampMs).toISOString(),
            lastPartTimestampMs: part1TimestampMs,
            lastPartTimestamp: new Date(part1TimestampMs).toISOString(),
            partMessageIds: [messageId],
            from: envelope.from,
            chars: envelope.chars,
            sha256: envelope.sha256,
            requestPost: envelope.request_post ?? null,
            replyPost: envelope.reply_post ?? null,
            text: body,
          });
          return;
        }

        const key = `${senderPeerLabel}:reply:${envelope.id}`;
        let entry = assemblies.get(key);
        if (!entry) {
          entry = { createdAtMs: now, expiresAtMs: null, envelope: null, part1MessageId: null, part1TimestampMs: null, parts: new Map() };
          assemblies.set(key, entry);
        }
        if (!entry.envelope) {
          entry.envelope = envelope;
          entry.part1MessageId = messageId;
          entry.part1TimestampMs = part1TimestampMs;
          entry.parts.set(1, { messageId, body, timestampMs: part1TimestampMs });
          for (const [partNum, piece] of [...entry.parts.entries()]) {
            if (partNum !== 1 && piece.total !== envelope.parts) entry.parts.delete(partNum);
          }
        }
        const assembled = buildAssembledReply(entry, senderPeerLabel, channelId);
        if (assembled) {
          assemblies.delete(key);
          await handlers.onReply?.(assembled);
        }
      }
      return;
    }

    if (parsed.kind !== "request" && parsed.kind !== "reply") return;
    const isKnown = parsed.kind === "request"
      ? handlers.isKnownRequest?.({ fromMachine: senderPeerLabel, requestId: parsed.id, messageId })
      : handlers.isKnownReply?.({ fromMachine: senderPeerLabel, requestId: parsed.id, messageId });
    if (isKnown) return;

    const partTimestampMs = extractTimestampMs(message);
    if (parsed.kind === "reply" && !Number.isFinite(partTimestampMs)) return;

    const key = `${senderPeerLabel}:${parsed.kind}:${parsed.id}`;
    let entry = assemblies.get(key);
    if (!entry) {
      entry = { createdAtMs: now, expiresAtMs: null, envelope: null, part1MessageId: null, part1TimestampMs: null, parts: new Map() };
      assemblies.set(key, entry);
    }
    if (entry.envelope && parsed.total !== entry.envelope.parts) return;
    if (!entry.parts.has(parsed.part)) {
      entry.parts.set(parsed.part, {
        messageId,
        body: parsed.body,
        total: parsed.total,
        timestampMs: partTimestampMs,
      });
    }
    if (entry.envelope) {
      if (parsed.kind === "request") {
        const assembled = buildAssembledRequest(entry, senderPeerLabel, channelId);
        if (assembled) {
          assemblies.delete(key);
          await handlers.onRequest?.(assembled);
        }
      } else {
        const assembled = buildAssembledReply(entry, senderPeerLabel, channelId);
        if (assembled) {
          assemblies.delete(key);
          await handlers.onReply?.(assembled);
        }
      }
    }
  }

  function handleMessage(message) {
    return enqueueInbound(() => processInboundMessage(message));
  }

  async function processInboundReaction(reaction, user) {
    if (closed || !reaction || !user) return;
    const table = getTable?.() ?? null;
    if (!table?.peerChannelId || !table?.machineLabel) return;
    const channelId = String(reaction.message?.channelId ?? reaction.message?.channel?.id ?? "");
    if (channelId !== table.peerChannelId) return;

    if (user.partial && typeof user.fetch === "function") {
      try {
        await user.fetch();
      } catch {
        // Proceed with the ID we already have; bot check below still guards trust.
      }
    }
    if (user.bot !== true) return;

    const ownBotId = context.bot?.id ?? context.discord?.client?.user?.id ?? null;
    const reactorPeerLabel = peerLabelForBot(table, user.id, ownBotId);
    if (!reactorPeerLabel) return;

    if (reaction.emoji?.id) return;
    const emoji = reaction.emoji?.name;
    if (typeof emoji !== "string" || !emoji) return;

    const messageId = reaction.message?.id ? String(reaction.message.id) : "";
    if (!messageId) return;

    await handlers.onReaction?.({
      peerChannelId: channelId,
      fromMachine: reactorPeerLabel,
      messageId,
      emoji,
    });
  }

  function handleReaction(reaction, user) {
    return enqueueInbound(() => processInboundReaction(reaction, user));
  }

  function sleepTracked(ms) {
    if (closed || ms <= 0) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        resolve();
      }, ms);
      pendingTimers.add(timer);
    });
  }

  async function postParts({
    exchange,
    channelId,
    messages,
    existingParts = [],
    onPartPosted,
    onPart1Timestamp,
  }) {
    const messageIds = messages.map((_, index) => existingParts[index]?.message_id ?? null);
    const timestamps = messages.map((_, index) => existingParts[index]?.timestamp ?? null);
    const minute = readMinuteMs();
    const baseRetryMs = Math.max(MIN_RETRY_MS, Math.min(INITIAL_RETRY_CAP_MS, Math.round(minute / 4)));
    const maxRetryMs = Math.max(baseRetryMs, Math.min(MAX_RETRY_CAP_MS, minute));

    for (let index = 0; index < messages.length; index += 1) {
      if (messageIds[index]) continue;
      let backoffMs = baseRetryMs;
      for (;;) {
        if (closed || exchange.state !== "open") {
          return { ok: false, permanent: false, reason: "exchange closed" };
        }
        if (Date.now() >= exchange.expires_at_ms) {
          return { ok: false, permanent: false, expired: true, reason: "request expired before Peer Channel post completed" };
        }
        try {
          const posted = await discordRequest("POST", `/channels/${channelId}/messages`, {
            token: context.token,
            body: { content: messages[index], allowed_mentions: ALLOWED_MENTIONS },
          });
          messageIds[index] = posted.id;
          const timestamp = typeof posted.timestamp === "string" && Number.isFinite(Date.parse(posted.timestamp))
            ? posted.timestamp
            : null;
          timestamps[index] = timestamp;
          if (onPartPosted) {
            await onPartPosted({
              partIndex: index,
              partCount: messages.length,
              messageId: posted.id,
              timestamp,
            });
          }
          if (index === 0 && onPart1Timestamp) {
            await onPart1Timestamp({ messageId: posted.id, timestamp });
          }
          break;
        } catch (error) {
          if (isPermanentDiscordFailure(error)) {
            log?.(`peer_channel_post_refused id=${exchange.request_id} part=${index + 1}/${messages.length} status=${error.status} error=${error.message}`);
            return {
              ok: false,
              permanent: true,
              reason: `Peer Channel post refused: ${error.message}`,
            };
          }
          const remainingMs = exchange.expires_at_ms - Date.now();
          if (closed || exchange.state !== "open" || remainingMs <= 0) {
            return { ok: false, permanent: false, expired: true, reason: error.message };
          }
          log?.(`peer_channel_post_retry id=${exchange.request_id} part=${index + 1}/${messages.length} error=${error.message}`);
          await sleepTracked(Math.min(backoffMs, remainingMs));
          backoffMs = Math.min(backoffMs * 2, maxRetryMs);
        }
      }
    }

    const lastPartTimestamp = timestamps[messages.length - 1] ?? null;
    const lastPartTimestampMs = lastPartTimestamp ? Date.parse(lastPartTimestamp) : NaN;
    return {
      ok: true,
      channel_id: channelId,
      message_id: messageIds[0],
      message_ids: messageIds,
      lastPartTimestamp,
      lastPartTimestampMs,
    };
  }

  async function postRequest(exchange, { senderPost, onPartPosted, onPart1Timestamp }) {
    const channelId = exchange.peer_channel_id;
    const { messages } = formatPeerRequestParts({
      requestId: exchange.request_id,
      fromMachine: exchange.from_machine,
      toMachine: exchange.to.machine,
      from: exchange.from,
      target: {
        project: exchange.to.project,
        ...(exchange.target_thread ? { thread: exchange.target_thread } : {}),
      },
      depth: exchange.depth,
      timeoutMinutes: exchange.timeout_minutes,
      text: exchange.text,
      senderPost,
    });
    return postParts({
      exchange,
      channelId,
      messages,
      existingParts: exchange.peer_post_parts ?? [],
      onPartPosted,
      onPart1Timestamp,
    });
  }

  async function postReply(exchange, { from, text, requestPost, replyPost, ownMachine, onPartPosted }) {
    const channelId = exchange.peer_channel_id;
    const { messages } = formatPeerReplyParts({
      requestId: exchange.request_id,
      fromMachine: ownMachine,
      toMachine: exchange.from.machine,
      from,
      to: exchange.from,
      text,
      requestPost,
      replyPost,
    });
    return postParts({
      exchange,
      channelId,
      messages,
      existingParts: exchange.peer_reply_post_parts ?? [],
      onPartPosted,
    });
  }

  function close() {
    closed = true;
    assemblies.clear();
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
  }

  return {
    postRequest,
    postReply,
    markMessage,
    handleMessage,
    handleReaction,
    setHandlers,
    close,
  };
}

module.exports = {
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
  isPermanentDiscordFailure,
  refusalCodeForPeerMark,
};
