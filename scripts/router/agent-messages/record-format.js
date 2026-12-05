"use strict";

// Shared format for visible Agent Message records in Discord.
// Builds collapsible Components V2 accent cards for project channels and threads,
// preserves legacy plain-text record helpers for Peer Channel envelopes and
// history compatibility, and recognises both forms via `extractMessageText`.
const crypto = require("node:crypto");
const { MESSAGE_LIMIT } = require("../chunks.js");

const RECORD_PREFIX = "-# ⇄ Agent ";
const CARD_RECORD_PREFIX = "-# ⇄ **Agent ";
const IS_COMPONENTS_V2 = 1 << 15;
const EPHEMERAL_FLAG = 1 << 6;
const ACCENT_REQUEST = 0x5865F2;
const ACCENT_REPLY = 0x23A55A;
const ACCENT_FAILED = 0xED4245;
const ACCENT_PENDING = 0xFAA61A;
// Safe headroom under Discord's 4000-char cap across all display text in a
// Components V2 message (leaving room for button labels and formatting).
const COMPONENTS_V2_TEXT_LIMIT = 3900;
const COUNTERPART_LINK_RESERVE = 110;
const TOGGLE_CUSTOM_ID_PREFIX = "ccdm:am:";
const APPROVAL_CUSTOM_ID_PREFIX = "ccdm:ama:";
const SAFE_REQUEST_KEY_RE = /^[A-Za-z0-9_-]{1,70}$/;
const TOGGLE_CUSTOM_ID_RE = /^ccdm:am:([qp]):([sr]):([A-Za-z0-9_-]{1,70}):([01])$/;
const APPROVAL_CUSTOM_ID_RE = /^ccdm:ama:([ad]):([A-Za-z0-9_-]{1,70})$/;

// Room reserved on a sender-side first chunk for the counterpart message ID
// added by the link edit once the receiver-side record exists.
const MESSAGE_ID_RESERVE = 40;
const RECORD_HEADER_RE = /^-# ⇄ Agent (Request|Reply) (?:to|from) \*\*.*\*\* · ([^\s·]+)(?: · (?:\[counterpart\]\([^)]+\)|not delivered: [^\s]+))?$/s;

function collectComponentText(components, out = []) {
  if (!Array.isArray(components)) return out;
  for (const node of components) {
    if (!node || typeof node !== "object") continue;
    const data = node.data && typeof node.data === "object" ? node.data : node;
    const type = node.type ?? data.type;
    if (type === 10) {
      const content = typeof node.content === "string"
        ? node.content
        : (typeof data.content === "string" ? data.content : "");
      if (content) out.push(content);
    }
    const children = Array.isArray(node.components)
      ? node.components
      : (Array.isArray(data.components) ? data.components : null);
    if (children) collectComponentText(children, out);
  }
  return out;
}

// Extracts readable text from a plain string, a REST message object, or a
// discord.js Message (including Components V2 TextDisplay components).
function extractMessageText(messageOrText) {
  if (typeof messageOrText === "string") return messageOrText;
  if (!messageOrText || typeof messageOrText !== "object") return "";
  if (typeof messageOrText.content === "string" && messageOrText.content.length > 0) {
    return messageOrText.content;
  }
  const parts = collectComponentText(messageOrText.components);
  return parts.length > 0 ? parts.join("\n") : "";
}

function isAgentMessageRecord(messageOrText) {
  const text = extractMessageText(messageOrText).trimStart();
  return text.startsWith(RECORD_PREFIX) || text.startsWith(CARD_RECORD_PREFIX);
}

// Wider guard for agent-written text (`reply` and `edit_message`): catches
// Discord subtext look-alikes (`-#` + 1-3 non-letter/non-digit symbols +
// optional markdown emphasis + `Agent`, any case and spacing) without changing
// exact record classification.
const RECORD_LOOKALIKE_RE = /^-#[^\S\r\n]+(?:[^\p{L}\p{N}\s]{1,3}[^\S\r\n]+|\p{S}[\p{S}\ufe0e\ufe0f]{0,2})(?:[*_~`]{1,6})?agent\b/iu;

function looksLikeAgentMessageRecord(text) {
  if (isAgentMessageRecord(text)) return true;
  return typeof text === "string" && RECORD_LOOKALIKE_RE.test(text.trimStart());
}

function formatConversationLabel(conversation) {
  const base = conversation.provider
    ? `${conversation.project}-${conversation.provider}`
    : conversation.project;
  const threadLabel = conversation.thread_id
    ? (conversation.thread_name || conversation.thread_id)
    : (conversation.thread || null);
  const withThread = threadLabel ? `${base} › ${threadLabel}` : base;
  return conversation.machine ? `${withThread} @ ${conversation.machine}` : withThread;
}

function messageLink(guildId, channelId, messageId) {
  return `https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${messageId}`;
}

function formatRecordHeader({ kind, direction, label, requestId, counterpartUrl, notDeliveredCode }) {
  const kindWord = kind === "reply" ? "Reply" : "Request";
  const base = `${RECORD_PREFIX}${kindWord} ${direction} **${label}** · ${requestId}`;
  if (counterpartUrl) return `${base} · [counterpart](${counterpartUrl})`;
  if (notDeliveredCode) return `${base} · not delivered: ${notDeliveredCode}`;
  return base;
}

function formatCardHeader({ kind, direction, label, requestId, charCount, counterpartUrl, notDeliveredCode }) {
  const kindWord = kind === "reply" ? "Reply" : "Request";
  const arrow = direction === "from" ? "←" : "→";
  let header = `${CARD_RECORD_PREFIX}${kindWord} ${arrow} ${label}** · ${requestId}`;
  if (Number.isInteger(charCount) && charCount >= 0) {
    header += ` · ${charCount} ${charCount === 1 ? "char" : "chars"}`;
  }
  if (counterpartUrl) return `${header} · [counterpart](${counterpartUrl})`;
  if (notDeliveredCode) return `${header} · not delivered: ${notDeliveredCode}`;
  return header;
}

function toggleKeyForRequestId(requestId) {
  const id = String(requestId ?? "");
  if (SAFE_REQUEST_KEY_RE.test(id)) return id;
  return `h_${crypto.createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
}

function buildToggleCustomId({ kind, side, requestId, action }) {
  const kindCode = kind === "reply" ? "p" : "q";
  const sideCode = side === "receiver" ? "r" : "s";
  const actionCode = action === "hide" ? "0" : "1";
  const key = toggleKeyForRequestId(requestId);
  return `${TOGGLE_CUSTOM_ID_PREFIX}${kindCode}:${sideCode}:${key}:${actionCode}`;
}

function parseToggleCustomId(customId) {
  if (typeof customId !== "string") return null;
  const match = TOGGLE_CUSTOM_ID_RE.exec(customId);
  if (!match) return null;
  return {
    kind: match[1] === "p" ? "reply" : "request",
    side: match[2] === "r" ? "receiver" : "sender",
    requestId: match[3],
    expand: match[4] === "1",
  };
}

function buildApprovalCustomId({ action, requestId }) {
  const actionCode = action === "deny" ? "d" : "a";
  return `${APPROVAL_CUSTOM_ID_PREFIX}${actionCode}:${toggleKeyForRequestId(requestId)}`;
}

function parseApprovalCustomId(customId) {
  if (typeof customId !== "string") return null;
  const match = APPROVAL_CUSTOM_ID_RE.exec(customId);
  if (!match) return null;
  return {
    action: match[1] === "d" ? "deny" : "approve",
    requestId: match[2],
  };
}

function buildApprovalCard({
  label,
  requestId,
  text,
  requestedBy = null,
  status = "pending",
  detail = null,
}) {
  const safeText = typeof text === "string" ? text : "";
  const body = safeText.length > 0 ? safeText : "(empty)";
  const guestLabel = requestedBy?.name ? ` (${requestedBy.name})` : "";
  let accentColor = ACCENT_PENDING;
  let title = `${CARD_RECORD_PREFIX}Request Approval Needed → ${label}** · ${requestId} · ${safeText.length} ${safeText.length === 1 ? "char" : "chars"}`;
  let subline = `-# Triggered during guest input${guestLabel} · Only the owner can approve or deny.`;
  if (status === "approved") {
    accentColor = ACCENT_REQUEST;
    title = `${CARD_RECORD_PREFIX}Request Approved → ${label}** · ${requestId}`;
    subline = `-# Approved by owner${detail ? ` · ${detail}` : ""}`;
  } else if (status === "denied") {
    accentColor = ACCENT_FAILED;
    title = `${CARD_RECORD_PREFIX}Request Denied → ${label}** · ${requestId}`;
    subline = `-# Denied by owner${detail ? ` · ${detail}` : ""}`;
  } else if (status === "expired") {
    accentColor = ACCENT_FAILED;
    title = `${CARD_RECORD_PREFIX}Request Approval Expired → ${label}** · ${requestId}`;
    subline = `-# Expired without owner approval${detail ? ` · ${detail}` : ""}`;
  } else if (status === "failed") {
    accentColor = ACCENT_FAILED;
    title = `${CARD_RECORD_PREFIX}Request Approval Failed → ${label}** · ${requestId}`;
    subline = `-# Approved by owner, but could not be sent${detail ? `: ${detail}` : ""}`;
  }

  const children = [
    { type: 10, content: `${title}\n${subline}` },
  ];

  if (status === "pending") {
    const truncatedNote = `-# *(Preview truncated — ${safeText.length} chars total)*`;
    const budget = Math.max(2, COMPONENTS_V2_TEXT_LIMIT - title.length - subline.length - truncatedNote.length - 10);
    const preview = body.length <= budget
      ? body
      : body.slice(0, sliceChunk(body, budget));
    children.push({ type: 14, divider: true, spacing: 1 });
    children.push({ type: 10, content: preview });
    if (body.length > budget) {
      children.push({ type: 10, content: truncatedNote });
    }
    children.push({
      type: 1,
      components: [
        {
          type: 2,
          style: 3,
          label: "✓ Approve",
          custom_id: buildApprovalCustomId({ action: "approve", requestId }),
        },
        {
          type: 2,
          style: 4,
          label: "✕ Deny",
          custom_id: buildApprovalCustomId({ action: "deny", requestId }),
        },
      ],
    });
  }

  return {
    flags: IS_COMPONENTS_V2,
    components: [{ type: 17, accent_color: accentColor, components: children }],
  };
}

function clampToCodePointBoundary(text, index) {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xD800 && code <= 0xDBFF) {
    return index > 1 ? index - 1 : Math.min(text.length, index + 1);
  }
  return index;
}

function splitCodePointSafe(text, limit) {
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= limit) {
      chunks.push(remaining);
      break;
    }
    const splitAt = sliceChunk(remaining, limit);
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt);
  }
  return chunks;
}

function formatOverflowFollowups(kind, requestId, remainder) {
  const kindWord = kind === "reply" ? "Reply" : "Request";
  const prefix = `${RECORD_PREFIX}${kindWord} · ${requestId} · continued\n`;
  const limit = Math.max(2, MESSAGE_LIMIT - prefix.length);
  return splitCodePointSafe(remainder, limit).map(chunk => `${prefix}${chunk}`);
}

function buildRecordCard({
  kind,
  side,
  direction,
  label,
  requestId,
  text,
  expanded = false,
  counterpartUrl = null,
  notDeliveredCode = null,
}) {
  const safeText = typeof text === "string" ? text : "";
  const accentColor = notDeliveredCode
    ? ACCENT_FAILED
    : (kind === "reply" ? ACCENT_REPLY : ACCENT_REQUEST);
  const header = formatCardHeader({
    kind,
    direction,
    label,
    requestId,
    charCount: expanded ? undefined : safeText.length,
    counterpartUrl,
    notDeliveredCode,
  });
  const section = {
    type: 9,
    components: [{ type: 10, content: header }],
    accessory: {
      type: 2,
      style: 2,
      label: expanded ? "▾ Hide" : "▸ Show",
      custom_id: buildToggleCustomId({
        kind,
        side,
        requestId,
        action: expanded ? "hide" : "show",
      }),
    },
  };

  if (!expanded) {
    return {
      flags: IS_COMPONENTS_V2,
      components: [{ type: 17, accent_color: accentColor, components: [section] }],
      overflowChunks: [],
    };
  }

  const body = safeText.length > 0 ? safeText : "(empty)";
  // Reserve room for a future counterpart link on unlinked cards so a later
  // link edit never shrinks an expanded card's inline body.
  const linkReserve = (!counterpartUrl && !notDeliveredCode) ? COUNTERPART_LINK_RESERVE : 0;
  const effectiveBudget = COMPONENTS_V2_TEXT_LIMIT - linkReserve;
  if (header.length + body.length <= effectiveBudget) {
    return {
      flags: IS_COMPONENTS_V2,
      components: [{
        type: 17,
        accent_color: accentColor,
        components: [
          section,
          { type: 14, divider: true, spacing: 1 },
          { type: 10, content: body },
        ],
      }],
      overflowChunks: [],
    };
  }

  const overflowNote = `-# *(Continued below — ${safeText.length} chars total)*`;
  const available = effectiveBudget - header.length - overflowNote.length;
  const inlineLimit = Math.max(2, available);
  const splitAt = sliceChunk(body, inlineLimit);
  const inlineBody = body.slice(0, splitAt);
  const remainder = body.slice(splitAt);
  const overflowChunks = remainder.length > 0 ? formatOverflowFollowups(kind, requestId, remainder) : [];

  return {
    flags: IS_COMPONENTS_V2,
    components: [{
      type: 17,
      accent_color: accentColor,
      components: [
        section,
        { type: 14, divider: true, spacing: 1 },
        { type: 10, content: inlineBody },
        { type: 10, content: overflowNote },
      ],
    }],
    overflowChunks,
  };
}

function linkSuffixReserve(guildId, channelId) {
  return ` · [counterpart](${messageLink(guildId, channelId, "")})`.length + MESSAGE_ID_RESERVE;
}

function formatContinuationHeader(kindWord, requestId, part, total) {
  return requestId
    ? `${RECORD_PREFIX}${kindWord} · ${requestId} · part ${part}/${total}`
    : `${RECORD_PREFIX}${kindWord} · part ${part}/${total}`;
}

function continuationMeta(header, options) {
  const match = RECORD_HEADER_RE.exec(header);
  const kindWord = options.kind
    ? (options.kind === "reply" ? "Reply" : "Request")
    : (match ? match[1] : (header.startsWith(`${RECORD_PREFIX}Reply `) ? "Reply" : "Request"));
  const requestId = options.requestId ?? (match ? match[2] : null);
  return { kindWord, requestId };
}

function sliceChunk(remaining, limit) {
  if (remaining.length <= limit) return remaining.length;
  const splitAt = remaining.lastIndexOf("\n", limit);
  const raw = splitAt < limit * 0.3 ? limit : splitAt;
  return clampToCodePointBoundary(remaining, raw);
}

function formatRecordChunks(header, text, options = {}) {
  const reserve = Math.max(0, options.reserveHeaderChars ?? 0);
  const full = `${header}\n${text}`;
  if (full.length + reserve <= MESSAGE_LIMIT) return [full];

  const { kindWord, requestId } = continuationMeta(header, options);
  const firstBodyLimit = Math.max(1, MESSAGE_LIMIT - header.length - 1 - reserve);

  let assumedTotal = 2;
  let parts = [];
  for (let pass = 0; pass < 6; pass++) {
    parts = [];
    let remaining = text;
    while (remaining.length > 0) {
      const index = parts.length;
      const limit = index === 0
        ? firstBodyLimit
        : Math.max(1, MESSAGE_LIMIT - formatContinuationHeader(kindWord, requestId, index + 1, assumedTotal).length - 1);
      const splitAt = sliceChunk(remaining, limit);
      parts.push(remaining.slice(0, splitAt));
      remaining = remaining.slice(splitAt);
    }
    if (parts.length === assumedTotal) break;
    assumedTotal = parts.length;
  }

  const total = parts.length;
  return parts.map((body, index) => (index === 0
    ? `${header}\n${body}`
    : `${formatContinuationHeader(kindWord, requestId, index + 1, total)}\n${body}`));
}

function withCounterpartLink(firstChunk, updatedHeader) {
  const newline = firstChunk.indexOf("\n");
  return newline < 0 ? updatedHeader : `${updatedHeader}${firstChunk.slice(newline)}`;
}

module.exports = {
  ACCENT_FAILED,
  ACCENT_PENDING,
  ACCENT_REPLY,
  ACCENT_REQUEST,
  APPROVAL_CUSTOM_ID_PREFIX,
  CARD_RECORD_PREFIX,
  COMPONENTS_V2_TEXT_LIMIT,
  EPHEMERAL_FLAG,
  IS_COMPONENTS_V2,
  RECORD_PREFIX,
  TOGGLE_CUSTOM_ID_PREFIX,
  buildApprovalCard,
  buildApprovalCustomId,
  buildRecordCard,
  buildToggleCustomId,
  collectComponentText,
  extractMessageText,
  formatCardHeader,
  formatContinuationHeader,
  formatConversationLabel,
  formatRecordChunks,
  formatRecordHeader,
  isAgentMessageRecord,
  linkSuffixReserve,
  looksLikeAgentMessageRecord,
  messageLink,
  parseApprovalCustomId,
  parseToggleCustomId,
  toggleKeyForRequestId,
  withCounterpartLink,
};
