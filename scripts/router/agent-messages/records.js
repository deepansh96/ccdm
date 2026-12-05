"use strict";

// Discord posting, linking, interaction toggling, and reaction marks for Agent
// Message records. Uses the Router's REST queue (respecting rate limits and
// waits) and project webhook manager, with empty `allowed_mentions` on every write.
const { discordRequest } = require("../discord-rest.js");
const { avatarUrl, webhookUsername } = require("../identity.js");
const { threadQuery } = require("../ops/reply.js");
const { withProjectWebhook } = require("../webhooks.js");
const { EPHEMERAL_FLAG } = require("./record-format.js");

const ALLOWED_MENTIONS = Object.freeze({ parse: [] });
const INTERACTION_CALLBACK_CHANNEL_MESSAGE = 4;
const INTERACTION_CALLBACK_UPDATE_MESSAGE = 7;

async function postRecord(context, {
  mode,
  route = null,
  channelId = null,
  card,
  contextPct,
  existingMessageIds = [],
  onChunkPosted = null,
}) {
  const targetChannelId = mode === "webhook" ? route.channel_id : channelId;
  const existingId = existingMessageIds[0] ?? null;

  if (existingId) {
    return {
      secret: null,
      channel_id: targetChannelId,
      message_id: existingId,
      message_ids: [existingId],
    };
  }

  if (mode === "webhook") {
    const username = webhookUsername(route.project, route.type, contextPct);
    const webhookCtx = { ...context, session: { route } };
    return withProjectWebhook(webhookCtx, async secret => {
      const message = await discordRequest("POST", `/webhooks/${secret.webhook_id}/${secret.token}`, {
        query: { wait: "true", with_components: "true", ...threadQuery(route) },
        body: {
          flags: card.flags,
          components: card.components,
          username,
          avatar_url: avatarUrl(route.type),
          allowed_mentions: ALLOWED_MENTIONS,
        },
      });
      if (onChunkPosted) {
        await onChunkPosted({ chunkIndex: 0, chunkCount: 1, messageId: message.id });
      }
      return {
        secret,
        channel_id: targetChannelId,
        message_id: message.id,
        message_ids: [message.id],
      };
    });
  }

  const message = await discordRequest("POST", `/channels/${targetChannelId}/messages`, {
    token: context.token,
    body: {
      flags: card.flags,
      components: card.components,
      allowed_mentions: ALLOWED_MENTIONS,
    },
  });
  if (onChunkPosted) {
    await onChunkPosted({ chunkIndex: 0, chunkCount: 1, messageId: message.id });
  }
  return {
    channel_id: targetChannelId,
    message_id: message.id,
    message_ids: [message.id],
  };
}

async function editWebhookRecord({ context, route, secret, messageId, card }) {
  const patch = activeSecret => discordRequest("PATCH", `/webhooks/${activeSecret.webhook_id}/${activeSecret.token}/messages/${messageId}`, {
    query: { with_components: "true", ...threadQuery(route) },
    body: {
      flags: card.flags,
      components: card.components,
      allowed_mentions: ALLOWED_MENTIONS,
    },
  });
  if (secret) return patch(secret);
  return withProjectWebhook({ ...context, session: { route } }, patch);
}

async function respondInteractionUpdate(interaction, card) {
  return discordRequest("POST", `/interactions/${interaction.id}/${interaction.token}/callback`, {
    body: {
      type: INTERACTION_CALLBACK_UPDATE_MESSAGE,
      data: {
        flags: card.flags,
        components: card.components,
        allowed_mentions: ALLOWED_MENTIONS,
      },
    },
  });
}

async function respondInteractionEphemeral(interaction, content) {
  return discordRequest("POST", `/interactions/${interaction.id}/${interaction.token}/callback`, {
    body: {
      type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
      data: {
        content,
        flags: EPHEMERAL_FLAG,
        allowed_mentions: ALLOWED_MENTIONS,
      },
    },
  });
}

async function sendInteractionFollowup(applicationId, interactionToken, content) {
  return discordRequest("POST", `/webhooks/${applicationId}/${interactionToken}`, {
    body: {
      content,
      flags: EPHEMERAL_FLAG,
      allowed_mentions: ALLOWED_MENTIONS,
    },
  });
}

async function reactMark(context, { channelId, messageId, emoji }) {
  await discordRequest(
    "PUT",
    `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
    { token: context.token },
  );
}

module.exports = {
  editWebhookRecord,
  postRecord,
  reactMark,
  respondInteractionEphemeral,
  respondInteractionUpdate,
  sendInteractionFollowup,
};
