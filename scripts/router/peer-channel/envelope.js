"use strict";

// Version-1 wire format for Peer Channel Agent Messages (ADR 0010).
// Part 1: `-# ⇄ Agent ...` header line, single-line JSON envelope, then text.
// Later parts: continuation header (`-# ⇄ Agent Request · <id> · part k/n`) and text.
// Every part is at most 2000 characters, and joining part texts equals the exact
// trimmed text sent.
const crypto = require("node:crypto");
const { MESSAGE_LIMIT } = require("../chunks.js");
const {
  RECORD_PREFIX,
  formatContinuationHeader,
  formatConversationLabel,
} = require("../agent-messages/record-format.js");

const ENVELOPE_VERSION = 1;

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Splits `remaining` at most `limit` UTF-16 code units without breaking a
// surrogate pair and without ending a non-final part on whitespace (which
// Discord trims from the end of a message).
function splitPart(remaining, limit) {
  if (remaining.length <= limit) return remaining.length;
  let splitAt = limit;
  if (splitAt > 1 && isHighSurrogate(remaining.charCodeAt(splitAt - 1)) && isLowSurrogate(remaining.charCodeAt(splitAt))) {
    splitAt -= 1;
  }
  let nonSpace = splitAt;
  while (nonSpace > 0 && /\s/.test(remaining[nonSpace - 1])) {
    nonSpace -= 1;
  }
  return nonSpace > 0 ? nonSpace : splitAt;
}

function buildRequestHeader({ fromMachine, toMachine, from, target, requestId }) {
  const fromLabel = formatConversationLabel({ ...from, machine: fromMachine });
  const toLabel = formatConversationLabel({
    project: target.project,
    provider: null,
    ...(target.thread ? { thread_id: target.thread, thread_name: target.thread } : {}),
    machine: toMachine,
  });
  return `${RECORD_PREFIX}Request from **${fromLabel}** to **${toLabel}** · ${requestId}`;
}

function formatPeerRequestParts({
  requestId,
  fromMachine,
  toMachine,
  from,
  target,
  depth,
  timeoutMinutes,
  text,
  senderPost,
}) {
  const trimmedText = text.trim();
  const chars = trimmedText.length;
  const sha256 = sha256Hex(trimmedText);
  const header = buildRequestHeader({ fromMachine, toMachine, from, target, requestId });

  const baseEnvelope = {
    v: ENVELOPE_VERSION,
    kind: "request",
    id: requestId,
    from_machine: fromMachine,
    to_machine: toMachine,
    from: {
      project: from.project,
      provider: from.provider,
      conversation_id: from.conversation_id,
      ...(from.thread_id ? { thread_id: from.thread_id, thread_name: from.thread_name ?? null } : {}),
    },
    target: {
      project: target.project,
      ...(target.thread ? { thread: target.thread } : {}),
    },
    depth,
    timeout_minutes: timeoutMinutes,
    parts: 1,
    chars,
    sha256,
    sender_post: senderPost
      ? { channel_id: senderPost.channel_id, message_id: senderPost.message_id }
      : null,
  };

  let assumedParts = 1;
  let bodyParts = [];
  let envelope = baseEnvelope;
  let envelopeLine = "";

  for (let pass = 0; pass < 6; pass += 1) {
    envelope = { ...baseEnvelope, parts: assumedParts };
    envelopeLine = JSON.stringify(envelope);
    const firstLimit = Math.max(1, MESSAGE_LIMIT - header.length - 1 - envelopeLine.length - 1);
    bodyParts = [];
    let remaining = trimmedText;
    while (remaining.length > 0) {
      const index = bodyParts.length;
      const limit = index === 0
        ? firstLimit
        : Math.max(1, MESSAGE_LIMIT - formatContinuationHeader("Request", requestId, index + 1, assumedParts).length - 1);
      const splitAt = splitPart(remaining, limit);
      bodyParts.push(remaining.slice(0, splitAt));
      remaining = remaining.slice(splitAt);
    }
    if (bodyParts.length === assumedParts) break;
    assumedParts = bodyParts.length;
  }

  const total = bodyParts.length;
  envelope = { ...baseEnvelope, parts: total };
  envelopeLine = JSON.stringify(envelope);

  const messages = bodyParts.map((body, index) => (index === 0
    ? `${header}\n${envelopeLine}\n${body}`
    : `${formatContinuationHeader("Request", requestId, index + 1, total)}\n${body}`));

  return { trimmedText, envelope, messages };
}

module.exports = {
  ENVELOPE_VERSION,
  formatPeerRequestParts,
  sha256Hex,
};
