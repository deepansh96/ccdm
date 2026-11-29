"use strict";

// Peer Channel owner (ADR 0010): posts Agent Requests (and later replies,
// marks, and catch-up) in the shared Discord Peer Channel.
const { DiscordError, discordRequest } = require("../discord-rest.js");
const { formatPeerRequestParts } = require("./envelope.js");

const ALLOWED_MENTIONS = Object.freeze({ parse: [] });
const DEFAULT_MINUTE_MS = 60000;
const MIN_RETRY_MS = 25;
const INITIAL_RETRY_CAP_MS = 250;
const MAX_RETRY_CAP_MS = 15000;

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

function createPeerChannel({ context, log }) {
  const pendingTimers = new Set();
  let closed = false;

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

    const existingParts = exchange.peer_post_parts ?? [];
    const messageIds = messages.map((_, index) => existingParts[index]?.message_id ?? null);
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

    return {
      ok: true,
      channel_id: channelId,
      message_id: messageIds[0],
      message_ids: messageIds,
    };
  }

  function close() {
    closed = true;
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
  }

  return { postRequest, close };
}

module.exports = { createPeerChannel, isPermanentDiscordFailure };
