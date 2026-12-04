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
// Single non-whitespace trailing sentinel appended to every part body only when
// a long whitespace run cannot be split on a non-whitespace boundary without
// Discord's content trimming removing part of the body.
const PART_END_SENTINEL = "|";
const CONTINUATION_HEADER_RE = /^-# ⇄ Agent (Request|Reply) · ([^\s·]+) · part (\d+)\/(\d+)$/;

const isNonEmptyString = value => typeof value === "string" && value.trim().length > 0;
const isPlainObject = value => Boolean(value && typeof value === "object" && !Array.isArray(value));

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
// surrogate pair.
function splitRawPart(remaining, limit) {
  if (remaining.length <= limit) return remaining.length;
  let splitAt = limit;
  if (splitAt > 1 && isHighSurrogate(remaining.charCodeAt(splitAt - 1)) && isLowSurrogate(remaining.charCodeAt(splitAt))) {
    splitAt -= 1;
  }
  return splitAt;
}

// Splits `remaining` at most `limit` UTF-16 code units without breaking a
// surrogate pair and without ending any part on whitespace (which Discord
// trims from the end of a message). Returns 0 when no safe split point exists.
function splitSafePart(remaining, limit) {
  if (remaining.length <= limit) {
    return remaining.length > 0 && !/\s/.test(remaining[remaining.length - 1]) ? remaining.length : 0;
  }
  const splitAt = splitRawPart(remaining, limit);
  let nonSpace = splitAt;
  while (nonSpace > 0 && /\s/.test(remaining[nonSpace - 1])) {
    nonSpace -= 1;
  }
  return nonSpace;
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

function buildReplyHeader({ fromMachine, toMachine, from, to, requestId }) {
  const fromLabel = formatConversationLabel({ ...from, machine: fromMachine });
  const toLabel = formatConversationLabel({ ...to, machine: toMachine });
  return `${RECORD_PREFIX}Reply from **${fromLabel}** to **${toLabel}** · ${requestId}`;
}

function buildPeerParts({ kindWord, requestId, header, baseEnvelope, trimmedText, partEnd = null }) {
  const sentinel = partEnd ?? "";
  const sentinelLen = sentinel.length;
  const envelopeTemplate = partEnd ? { ...baseEnvelope, part_end: partEnd } : baseEnvelope;
  let assumedParts = 1;
  let bodyParts = [];
  let envelope = envelopeTemplate;
  let envelopeLine = "";

  for (let pass = 0; pass < 6; pass += 1) {
    envelope = { ...envelopeTemplate, parts: assumedParts };
    envelopeLine = JSON.stringify(envelope);
    const firstLimit = Math.max(1, MESSAGE_LIMIT - header.length - 1 - envelopeLine.length - 1 - sentinelLen);
    bodyParts = [];
    let remaining = trimmedText;
    while (remaining.length > 0) {
      const index = bodyParts.length;
      const limit = index === 0
        ? firstLimit
        : Math.max(1, MESSAGE_LIMIT - formatContinuationHeader(kindWord, requestId, index + 1, assumedParts).length - 1 - sentinelLen);
      const splitAt = partEnd ? splitRawPart(remaining, limit) : splitSafePart(remaining, limit);
      if (splitAt <= 0) return null;
      bodyParts.push(remaining.slice(0, splitAt));
      remaining = remaining.slice(splitAt);
    }
    if (bodyParts.length === assumedParts) break;
    assumedParts = bodyParts.length;
  }

  const total = bodyParts.length;
  envelope = { ...envelopeTemplate, parts: total };
  envelopeLine = JSON.stringify(envelope);

  const messages = bodyParts.map((body, index) => (index === 0
    ? `${header}\n${envelopeLine}\n${body}${sentinel}`
    : `${formatContinuationHeader(kindWord, requestId, index + 1, total)}\n${body}${sentinel}`));

  return { trimmedText, envelope, messages };
}

function formatPeerParts({ kindWord, requestId, header, baseEnvelope, trimmedText }) {
  const plain = buildPeerParts({ kindWord, requestId, header, baseEnvelope, trimmedText, partEnd: null });
  if (plain && plain.messages.every(msg => msg.trim() === msg)) return plain;
  return buildPeerParts({ kindWord, requestId, header, baseEnvelope, trimmedText, partEnd: PART_END_SENTINEL });
}

function stripPartEnd(body, partEnd) {
  if (partEnd === undefined) return { ok: true, body };
  if (typeof body !== "string" || !body.endsWith(partEnd)) return { ok: false, body: "" };
  return { ok: true, body: body.slice(0, -partEnd.length) };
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

  return formatPeerParts({ kindWord: "Request", requestId, header, baseEnvelope, trimmedText });
}

function formatPeerReplyParts({
  requestId,
  fromMachine,
  toMachine,
  from,
  to,
  text,
  requestPost,
  replyPost,
}) {
  const trimmedText = text.trim();
  const chars = trimmedText.length;
  const sha256 = sha256Hex(trimmedText);
  const header = buildReplyHeader({ fromMachine, toMachine, from, to, requestId });

  const baseEnvelope = {
    v: ENVELOPE_VERSION,
    kind: "reply",
    id: requestId,
    from_machine: fromMachine,
    to_machine: toMachine,
    from: {
      project: from.project,
      provider: from.provider,
      conversation_id: from.conversation_id,
      ...(from.thread_id ? { thread_id: from.thread_id, thread_name: from.thread_name ?? null } : {}),
    },
    parts: 1,
    chars,
    sha256,
    request_post: requestPost
      ? { channel_id: requestPost.channel_id, message_id: requestPost.message_id }
      : null,
    reply_post: replyPost
      ? { channel_id: replyPost.channel_id, message_id: replyPost.message_id }
      : null,
  };

  return formatPeerParts({ kindWord: "Reply", requestId, header, baseEnvelope, trimmedText });
}

// Reads strictly by line position and never scans body text.
function parsePeerMessage(content) {
  if (typeof content !== "string") return null;
  const firstNl = content.indexOf("\n");
  if (firstNl <= 0) return null;
  const line1 = content.slice(0, firstNl);
  if (!line1.startsWith(RECORD_PREFIX)) return null;

  const contMatch = CONTINUATION_HEADER_RE.exec(line1);
  if (contMatch) {
    const part = Number(contMatch[3]);
    const total = Number(contMatch[4]);
    if (!Number.isInteger(part) || !Number.isInteger(total) || part < 2 || total < 2 || part > total) {
      return null;
    }
    return {
      continuation: true,
      kind: contMatch[1].toLowerCase(),
      id: contMatch[2],
      part,
      total,
      body: content.slice(firstNl + 1),
    };
  }

  const secondNl = content.indexOf("\n", firstNl + 1);
  if (secondNl < 0) return null;
  const envelopeLine = content.slice(firstNl + 1, secondNl);
  let envelope;
  try {
    envelope = JSON.parse(envelopeLine);
  } catch {
    return null;
  }
  if (!isPlainObject(envelope)) return null;
  return {
    continuation: false,
    header: line1,
    envelope,
    body: content.slice(secondNl + 1),
  };
}

function isValidPostRef(value) {
  return value === null || value === undefined || (
    isPlainObject(value)
    && isNonEmptyString(value.channel_id)
    && isNonEmptyString(value.message_id)
  );
}

function isValidRequestEnvelope(envelope) {
  if (!isPlainObject(envelope)) return false;
  if (envelope.v !== ENVELOPE_VERSION || envelope.kind !== "request") return false;
  if (!isNonEmptyString(envelope.id)) return false;
  if (!isNonEmptyString(envelope.from_machine) || !isNonEmptyString(envelope.to_machine)) return false;
  if (!isPlainObject(envelope.from)
    || !isNonEmptyString(envelope.from.project)
    || !isNonEmptyString(envelope.from.provider)
    || !isNonEmptyString(envelope.from.conversation_id)) {
    return false;
  }
  if (envelope.from.thread_id !== undefined && !isNonEmptyString(envelope.from.thread_id)) return false;
  if (envelope.from.thread_name !== undefined && envelope.from.thread_name !== null && typeof envelope.from.thread_name !== "string") {
    return false;
  }
  if (!isPlainObject(envelope.target) || !isNonEmptyString(envelope.target.project)) return false;
  if (envelope.target.thread !== undefined && !isNonEmptyString(envelope.target.thread)) return false;
  if (!Number.isInteger(envelope.depth) || envelope.depth < 1) return false;
  if (!Number.isInteger(envelope.timeout_minutes) || envelope.timeout_minutes < 1) return false;
  if (!Number.isInteger(envelope.parts) || envelope.parts < 1) return false;
  if (envelope.part_end !== undefined && envelope.part_end !== PART_END_SENTINEL) return false;
  if (!isValidPostRef(envelope.sender_post)) return false;
  return true;
}

function isValidReplyEnvelope(envelope) {
  if (!isPlainObject(envelope)) return false;
  if (envelope.v !== ENVELOPE_VERSION || envelope.kind !== "reply") return false;
  if (!isNonEmptyString(envelope.id)) return false;
  if (!isNonEmptyString(envelope.from_machine) || !isNonEmptyString(envelope.to_machine)) return false;
  if (!isPlainObject(envelope.from)
    || !isNonEmptyString(envelope.from.project)
    || !isNonEmptyString(envelope.from.provider)
    || !isNonEmptyString(envelope.from.conversation_id)) {
    return false;
  }
  if (envelope.from.thread_id !== undefined && !isNonEmptyString(envelope.from.thread_id)) return false;
  if (envelope.from.thread_name !== undefined && envelope.from.thread_name !== null && typeof envelope.from.thread_name !== "string") {
    return false;
  }
  if (!Number.isInteger(envelope.parts) || envelope.parts < 1) return false;
  if (envelope.part_end !== undefined && envelope.part_end !== PART_END_SENTINEL) return false;
  if (!isValidPostRef(envelope.request_post)) return false;
  if (!isValidPostRef(envelope.reply_post)) return false;
  return true;
}

module.exports = {
  ENVELOPE_VERSION,
  PART_END_SENTINEL,
  formatPeerReplyParts,
  formatPeerRequestParts,
  isValidReplyEnvelope,
  isValidRequestEnvelope,
  parsePeerMessage,
  sha256Hex,
  stripPartEnd,
};
