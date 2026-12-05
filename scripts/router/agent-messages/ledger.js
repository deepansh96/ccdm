"use strict";

// Append-only JSON Lines ledger for Agent Messages in the Router's private
// state directory. Every state change is appended and synced before taking
// effect; a write failure surfaces as `ledger_unavailable`.
const { chmod, open, readFile } = require("node:fs/promises");
const path = require("node:path");
const { writeFileAtomic } = require("../../platform/atomic.js");
const { ensurePrivateDir, makeFilePrivate } = require("../../platform/privacy.js");
const { OpError } = require("../ops/errors.js");

const LEDGER_VERSION = 1;
const LEDGER_FILENAME = "agent-messages.jsonl";
const VALID_OPS = new Set(["agent_request", "agent_reply"]);
const VALID_POST_KINDS = new Set(["request", "reply", "approval"]);
const VALID_POST_SIDES = new Set(["sender", "receiver"]);
const VALID_DELIVERY_KINDS = new Set(["request", "reply", "notice"]);
const VALID_PEER_MARK_DIRECTIONS = new Set(["placed", "received"]);
const VALID_APPROVAL_DECISIONS = new Set(["approved", "denied", "expired", "failed"]);

const isNonEmptyString = value => typeof value === "string" && value.trim().length > 0;
const isNonEmptyStringArray = value => Array.isArray(value) && value.every(isNonEmptyString);
const isPlainObject = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const isValidIso = value => typeof value === "string" && Number.isFinite(Date.parse(value));

function isValidConversation(value) {
  return isPlainObject(value)
    && isNonEmptyString(value.project)
    && isNonEmptyString(value.provider)
    && isNonEmptyString(value.conversation_id);
}

function isValidPeerConversation(value) {
  return isPlainObject(value)
    && isNonEmptyString(value.project)
    && isNonEmptyString(value.machine);
}

function isValidAnyConversation(value) {
  return isValidConversation(value) || isValidPeerConversation(value);
}

function validateRecord(record) {
  if (!isPlainObject(record)) return "record must be a JSON object";
  if (record.v !== LEDGER_VERSION) return `unsupported ledger version: ${record.v}`;
  if (!isValidIso(record.at)) return "missing or invalid timestamp";
  if (typeof record.type !== "string") return "missing record type";

  switch (record.type) {
    case "request":
      if (!isNonEmptyString(record.request_id)) return "request missing request_id";
      if (!isValidAnyConversation(record.from) || !isValidAnyConversation(record.to)) return "request missing conversation";
      if (!record.from.machine && !isNonEmptyString(record.from_launch)) return "request missing launch";
      if (!record.to.machine && !isNonEmptyString(record.to_launch)) return "request missing launch";
      if (typeof record.text !== "string") return "request missing text";
      if (!Number.isInteger(record.depth) || record.depth < 1) return "request invalid depth";
      if (!isValidIso(record.expires_at)) return "request invalid expires_at";
      if (!isNonEmptyString(record.idempotency_key)) return "request missing idempotency_key";
      if (record.delivery_id !== undefined && !isNonEmptyString(record.delivery_id)) return "request invalid delivery_id";
      if (record.peer_extra_part1_ids !== undefined && !isNonEmptyStringArray(record.peer_extra_part1_ids)) return "request invalid peer_extra_part1_ids";
      return null;
    case "refusal":
      if (!isNonEmptyString(record.refusal_id)) return "refusal missing refusal_id";
      if (!VALID_OPS.has(record.op)) return "refusal invalid op";
      if (!isValidAnyConversation(record.from)) return "refusal missing from";
      if (!isNonEmptyString(record.code) || typeof record.message !== "string") return "refusal missing code or message";
      if (!record.from.machine && !isNonEmptyString(record.from_launch)) return "refusal missing key";
      if (!isNonEmptyString(record.idempotency_key)) return "refusal missing key";
      if (record.peer_extra_part1_ids !== undefined && !isNonEmptyStringArray(record.peer_extra_part1_ids)) return "refusal invalid peer_extra_part1_ids";
      if (record.peer_part_message_ids !== undefined && !isNonEmptyStringArray(record.peer_part_message_ids)) return "refusal invalid peer_part_message_ids";
      return null;
    case "post":
      if (!isNonEmptyString(record.request_id)) return "post missing request_id";
      if (!VALID_POST_KINDS.has(record.kind) || !VALID_POST_SIDES.has(record.side)) return "post invalid kind or side";
      if (!isNonEmptyString(record.channel_id)) return "post missing channel_id";
      if (record.text !== undefined && typeof record.text !== "string") return "post invalid text";
      if (record.label !== undefined && !isNonEmptyString(record.label)) return "post invalid label";
      if (record.not_delivered_code !== undefined && !isNonEmptyString(record.not_delivered_code)) return "post invalid not_delivered_code";
      return null;
    case "post_chunk":
      if (!isNonEmptyString(record.request_id)) return "post_chunk missing request_id";
      if (!VALID_POST_KINDS.has(record.kind) || !VALID_POST_SIDES.has(record.side)) return "post_chunk invalid kind or side";
      if (!isNonEmptyString(record.channel_id)) return "post_chunk missing channel_id";
      if (!Number.isInteger(record.chunk_index) || record.chunk_index < 0) return "post_chunk invalid chunk_index";
      if (!Number.isInteger(record.chunk_count) || record.chunk_count < 1 || record.chunk_index >= record.chunk_count) return "post_chunk invalid chunk_count";
      if (!isNonEmptyString(record.message_id)) return "post_chunk missing message_id";
      return null;
    case "delivery":
      if (!isNonEmptyString(record.delivery_id)) return "delivery missing delivery_id";
      if (!VALID_DELIVERY_KINDS.has(record.kind)) return "delivery invalid kind";
      if (!isNonEmptyString(record.request_id)) return "delivery missing request_id";
      if (!isValidConversation(record.to) || !isNonEmptyString(record.to_launch)) return "delivery missing target";
      return null;
    case "ack":
      if (!isNonEmptyString(record.delivery_id) || !isNonEmptyString(record.request_id)) return "ack missing id";
      return null;
    case "reply":
      if (!isNonEmptyString(record.request_id)) return "reply missing request_id";
      if (!isValidAnyConversation(record.from) || !isValidAnyConversation(record.to)) return "reply missing conversation";
      if (!record.from.machine && !isNonEmptyString(record.from_launch)) return "reply missing body";
      if (typeof record.text !== "string") return "reply missing body";
      if (!isNonEmptyString(record.idempotency_key)) return "reply missing idempotency_key";
      if (record.to.machine && record.delivered_to_live_session !== null && typeof record.delivered_to_live_session !== "boolean") return "reply missing delivered_to_live_session";
      if (!record.to.machine && typeof record.delivered_to_live_session !== "boolean") return "reply missing delivered_to_live_session";
      if (record.delivery_id !== undefined && !isNonEmptyString(record.delivery_id)) return "reply invalid delivery_id";
      return null;
    case "expired":
      if (!isNonEmptyString(record.request_id)) return "expired missing request_id";
      if (record.delivery_id !== undefined && !isNonEmptyString(record.delivery_id)) return "expired invalid delivery_id";
      if (record.reason !== undefined && !isNonEmptyString(record.reason)) return "expired invalid reason";
      return null;
    case "failed":
      if (!isNonEmptyString(record.request_id)) return "failed missing request_id";
      if (record.delivery_id !== undefined && !isNonEmptyString(record.delivery_id)) return "failed invalid delivery_id";
      return null;
    case "mark":
      if (!isNonEmptyString(record.request_id)) return "mark missing request_id";
      if (!VALID_POST_SIDES.has(record.side)) return "mark invalid side";
      if (!isNonEmptyString(record.emoji)) return "mark missing emoji";
      return null;
    case "peer_post_part":
      if (!isNonEmptyString(record.request_id)) return "peer_post_part missing request_id";
      if (!VALID_POST_KINDS.has(record.kind)) return "peer_post_part invalid kind";
      if (!isNonEmptyString(record.channel_id)) return "peer_post_part missing channel_id";
      if (!Number.isInteger(record.part_index) || record.part_index < 0) return "peer_post_part invalid part_index";
      if (!Number.isInteger(record.part_count) || record.part_count < 1 || record.part_index >= record.part_count) return "peer_post_part invalid part_count";
      if (!isNonEmptyString(record.message_id)) return "peer_post_part missing message_id";
      if (record.discord_timestamp !== undefined && record.discord_timestamp !== null && !isValidIso(record.discord_timestamp)) return "peer_post_part invalid discord_timestamp";
      return null;
    case "peer_expiry":
      if (!isNonEmptyString(record.request_id)) return "peer_expiry missing request_id";
      if (!isValidIso(record.expires_at)) return "peer_expiry invalid expires_at";
      if (!isNonEmptyString(record.part1_message_id)) return "peer_expiry missing part1_message_id";
      if (!isValidIso(record.part1_timestamp)) return "peer_expiry invalid part1_timestamp";
      return null;
    case "peer_mark":
      if (!isNonEmptyString(record.request_id)) return "peer_mark missing request_id";
      if (!isNonEmptyString(record.channel_id)) return "peer_mark missing channel_id";
      if (!isNonEmptyString(record.message_id)) return "peer_mark missing message_id";
      if (!isNonEmptyString(record.emoji)) return "peer_mark missing emoji";
      if (!VALID_PEER_MARK_DIRECTIONS.has(record.direction)) return "peer_mark invalid direction";
      return null;
    case "pending_approval":
      if (!isNonEmptyString(record.request_id)) return "pending_approval missing request_id";
      if (!isValidConversation(record.from) || !isValidAnyConversation(record.to)) return "pending_approval missing conversation";
      if (!isNonEmptyString(record.from_launch)) return "pending_approval missing from_launch";
      if (!isNonEmptyString(record.raw_target)) return "pending_approval missing raw_target";
      if (typeof record.text !== "string") return "pending_approval missing text";
      if (!Number.isInteger(record.depth) || record.depth < 1) return "pending_approval invalid depth";
      if (!isValidIso(record.expires_at)) return "pending_approval invalid expires_at";
      if (!isNonEmptyString(record.idempotency_key)) return "pending_approval missing idempotency_key";
      if (record.delivery_id !== undefined && !isNonEmptyString(record.delivery_id)) return "pending_approval invalid delivery_id";
      return null;
    case "approval_decision":
      if (!isNonEmptyString(record.request_id)) return "approval_decision missing request_id";
      if (!VALID_APPROVAL_DECISIONS.has(record.decision)) return "approval_decision invalid decision";
      if (record.delivery_id !== undefined && !isNonEmptyString(record.delivery_id)) return "approval_decision invalid delivery_id";
      return null;
    default:
      return `unknown record type: ${record.type}`;
  }
}

function ledgerPath(stateDir) {
  return path.join(stateDir, LEDGER_FILENAME);
}

function createAgentMessageLedger({ stateDir }) {
  const file = ledgerPath(stateDir);
  let queue = Promise.resolve();
  let dirReady = false;
  let filePrivate = false;
  let unavailableError = null;

  function unavailableOpError(detail = unavailableError) {
    return new OpError("ledger_unavailable", `agent message ledger unavailable: ${detail}`);
  }

  async function writeLine(record) {
    if (unavailableError !== null) throw unavailableOpError();
    try {
      if (!dirReady) {
        await ensurePrivateDir(stateDir);
        dirReady = true;
      }
      const handle = await open(file, "a", 0o600);
      try {
        if (!filePrivate) {
          if (process.platform === "win32") await makeFilePrivate(file);
          else await chmod(file, 0o600);
          filePrivate = true;
        }
        await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      filePrivate = false;
      throw unavailableOpError(error.message);
    }
  }

  async function read() {
    let raw;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        return { ok: true, exists: false, records: [], tornFinalLine: false };
      }
      unavailableError = error.message;
      return { ok: false, exists: true, records: [], tornFinalLine: false, error: unavailableError };
    }

    if (raw.length === 0) {
      return { ok: true, exists: true, records: [], tornFinalLine: false };
    }

    const hasTrailingNewline = raw.endsWith("\n");
    const lines = raw.split("\n");
    if (hasTrailingNewline) lines.pop();

    const records = [];
    let tornFinalLine = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
      const isUnterminatedFinal = !hasTrailingNewline && i === lines.length - 1;
      if (line.length === 0) {
        unavailableError = `invalid empty ledger line ${i + 1}`;
        return { ok: false, exists: true, records: [], tornFinalLine: false, error: unavailableError };
      }
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        if (isUnterminatedFinal && (line === "{" || line.startsWith('{"'))) {
          tornFinalLine = true;
          break;
        }
        unavailableError = `corrupt ledger line ${i + 1}: ${error.message}`;
        return { ok: false, exists: true, records: [], tornFinalLine: false, error: unavailableError };
      }
      const problem = validateRecord(parsed);
      if (problem) {
        unavailableError = `invalid ledger line ${i + 1}: ${problem}`;
        return { ok: false, exists: true, records: [], tornFinalLine: false, error: unavailableError };
      }
      records.push(parsed);
    }

    return { ok: true, exists: true, records, tornFinalLine };
  }

  async function compact(records) {
    if (unavailableError !== null) return { ok: false, error: unavailableError };
    try {
      await ensurePrivateDir(stateDir);
      dirReady = true;
      const content = records.length > 0 ? `${records.map(record => JSON.stringify(record)).join("\n")}\n` : "";
      await writeFileAtomic(file, content, { mode: 0o600 });
      if (process.platform === "win32") await makeFilePrivate(file);
      filePrivate = true;
      return { ok: true };
    } catch (error) {
      filePrivate = false;
      unavailableError = error.message;
      return { ok: false, error: unavailableError };
    }
  }

  return {
    path: file,
    read,
    compact,
    error() {
      return unavailableError;
    },
    health() {
      return { ok: unavailableError === null, error: unavailableError };
    },
    // Serialized append: a failed write rejects only its caller and leaves the
    // queue usable for later attempts.
    append(fields) {
      if (unavailableError !== null) return Promise.reject(unavailableOpError());
      const record = { v: LEDGER_VERSION, at: new Date().toISOString(), ...fields };
      const run = queue.then(() => writeLine(record), () => writeLine(record));
      queue = run.catch(() => {});
      return run.then(() => record);
    },
  };
}

module.exports = { LEDGER_FILENAME, LEDGER_VERSION, createAgentMessageLedger, ledgerPath };
