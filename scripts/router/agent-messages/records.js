"use strict";

// Discord posting, linking, and reaction marks for Agent Message records.
// Uses the Router's REST queue (respecting rate limits and waits) and project
// webhook manager, with empty `allowed_mentions` on every write.
const { discordRequest } = require("../discord-rest.js");
const { avatarUrl, webhookUsername } = require("../identity.js");
const { threadQuery } = require("../ops/reply.js");
const { withProjectWebhook } = require("../webhooks.js");
const { formatRecordChunks, withCounterpartLink } = require("./record-format.js");

const ALLOWED_MENTIONS = Object.freeze({ parse: [] });

async function postChunks({ chunks, existingMessageIds = [], sendChunk, onChunkPosted = null }) {
  const ids = chunks.map((_, index) => existingMessageIds[index] ?? null);
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      if (ids[i]) continue;
      const message = await sendChunk(chunks[i]);
      ids[i] = message.id;
      if (onChunkPosted) {
        await onChunkPosted({ chunkIndex: i, chunkCount: chunks.length, messageId: message.id });
      }
    }
    return ids;
  } catch (error) {
    if (ids[0]) error.firstMessageId = ids[0];
    throw error;
  }
}

async function postRecord(context, {
  mode,
  route = null,
  channelId = null,
  header,
  text,
  contextPct,
  reserveHeaderChars = 0,
  existingMessageIds = [],
  onChunkPosted = null,
}) {
  const chunks = formatRecordChunks(header, text, { reserveHeaderChars });
  const targetChannelId = mode === "webhook" ? route.channel_id : channelId;

  if (mode === "webhook") {
    const existing = chunks.map((_, index) => existingMessageIds[index] ?? null);
    if (existing.every(Boolean)) {
      return {
        secret: null,
        channel_id: targetChannelId,
        message_id: existing[0],
        message_ids: existing,
        firstChunk: chunks[0],
      };
    }
    const username = webhookUsername(route.project, route.type, contextPct);
    const webhookCtx = { ...context, session: { route } };
    return withProjectWebhook(webhookCtx, async secret => {
      const ids = await postChunks({
        chunks,
        existingMessageIds,
        onChunkPosted,
        sendChunk: content => discordRequest("POST", `/webhooks/${secret.webhook_id}/${secret.token}`, {
          query: { wait: "true", ...threadQuery(route) },
          body: {
            content,
            username,
            avatar_url: avatarUrl(route.type),
            allowed_mentions: ALLOWED_MENTIONS,
          },
        }),
      });
      return {
        secret,
        channel_id: targetChannelId,
        message_id: ids[0],
        message_ids: ids,
        firstChunk: chunks[0],
      };
    });
  }

  const ids = await postChunks({
    chunks,
    existingMessageIds,
    onChunkPosted,
    sendChunk: content => discordRequest("POST", `/channels/${targetChannelId}/messages`, {
      token: context.token,
      body: { content, allowed_mentions: ALLOWED_MENTIONS },
    }),
  });
  return {
    channel_id: targetChannelId,
    message_id: ids[0],
    message_ids: ids,
    firstChunk: chunks[0],
  };
}

async function editWebhookRecord({ context, route, secret, messageId, firstChunk, updatedHeader }) {
  const patch = activeSecret => discordRequest("PATCH", `/webhooks/${activeSecret.webhook_id}/${activeSecret.token}/messages/${messageId}`, {
    query: threadQuery(route),
    body: {
      content: withCounterpartLink(firstChunk, updatedHeader),
      allowed_mentions: ALLOWED_MENTIONS,
    },
  });
  if (secret) return patch(secret);
  return withProjectWebhook({ ...context, session: { route } }, patch);
}

async function reactMark(context, { channelId, messageId, emoji }) {
  await discordRequest(
    "PUT",
    `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
    { token: context.token },
  );
}

module.exports = { editWebhookRecord, postRecord, reactMark };
