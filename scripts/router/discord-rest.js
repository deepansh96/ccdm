"use strict";

// Minimal Discord REST calls. `token` is the root bot token; webhook
// executes authenticate with the webhook's own token in the URL instead.
//
// Every call goes through a per-route queue that absorbs rate limits: it
// waits out exhausted buckets (`X-RateLimit-Remaining: 0`), retries 429s after
// `Retry-After`, and pauses every route on a global 429. A call that cannot be
// sent within the wait bound fails with the typed `rate_limited` code, so
// callers never see a raw 429.
//
// A Router request also carries its client's deadline (`withDeadline`): once
// the client has given up, queued or rate-limited work for that request fails
// as `timeout` before its next send, so a caller's retry never duplicates it.
const { AsyncLocalStorage } = require("node:async_hooks");
const { envMs } = require("./deadlines.js");
const { OpError } = require("./ops/errors.js");

const API = "https://discord.com/api/v10";
// Real defaults; tests shorten them through the environment.
const DEFAULT_RATE_LIMIT = Object.freeze({ maxWaitMs: 30000, fallbackRetryMs: 1000 });

class DiscordError extends Error {
  constructor(status, body) {
    super(`Discord API ${status}${body?.message ? `: ${body.message}` : ""}`);
    this.status = status;
    this.body = body;
  }
}

function rateLimitSettings(env = process.env) {
  return {
    maxWaitMs: envMs("CCDM_ROUTER_RATE_LIMIT_MAX_WAIT_MS", DEFAULT_RATE_LIMIT.maxWaitMs, { env }),
    fallbackRetryMs: envMs("CCDM_ROUTER_RATE_LIMIT_FALLBACK_MS", DEFAULT_RATE_LIMIT.fallbackRetryMs, { env }),
  };
}

// Discord limits per route, split by its major parameter (channel, guild, or
// webhook/application id): the ids after these collections share the limit, and
// interaction/webhook tokens are normalized out so per-interaction tokens never
// accumulate in `bucketHashes` or `bucketResets`.
const MINOR = new Set(["messages", "reactions", "members", "roles", "permissions", "invites", "users"]);
function routeKey(method, route) {
  if (/^\/interactions\/[^/]+\/[^/]+\/callback$/.test(route)) {
    return `${method} /interactions/:id/:token/callback`;
  }
  const parts = route.split("/");
  if (parts[1] === "webhooks" && parts.length >= 4) {
    const normalized = parts.map((part, index) => {
      if (index === 3) return ":token";
      if (MINOR.has(parts[index - 1])) return ":id";
      return part;
    });
    return `${method} ${normalized.join("/")}`;
  }
  return `${method} ${parts.map((part, index) => (MINOR.has(parts[index - 1]) ? ":id" : part)).join("/")}`;
}

function majorParameter(route) {
  if (/^\/interactions\//.test(route)) return "";
  const match = /^\/(channels|guilds|webhooks)\/([^/]+)/.exec(route);
  if (!match) return "";
  return match[2];
}

// route key -> Discord's bucket hash; bucket id -> when it resets (ms epoch).
const bucketHashes = new Map();
const bucketResets = new Map();
// route key -> the tail of that route's queue.
const queues = new Map();
let globalResetAt = 0;
// The deadline (ms epoch) of the client request being served, if it sent one.
const requestDeadline = new AsyncLocalStorage();
// Observers notified with timing metadata from every Discord HTTP response.
const responseObservers = new Set();

function onDiscordResponse(observer) {
  responseObservers.add(observer);
  return () => {
    responseObservers.delete(observer);
  };
}

function notifyResponseObservers(sample) {
  for (const observer of responseObservers) {
    try {
      observer(sample);
    } catch { /* Observer failures never affect REST callers. */ }
  }
}

// Runs `fn` with every Discord call it makes bounded by `deadline` (none if not a number).
function withDeadline(deadline, fn) {
  return requestDeadline.run(Number.isFinite(deadline) ? deadline : null, fn);
}

function currentDeadline() {
  return requestDeadline.getStore() ?? null;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function bucketId(key, route) {
  const hash = bucketHashes.get(key);
  return hash ? `${hash}:${majorParameter(route)}` : key;
}

function seconds(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== "" && Number.isFinite(number) && number >= 0 ? number * 1000 : null;
}

function expired(route) {
  return new OpError("timeout", `the client gave up before ${route.split("/")[1]} could be sent`);
}

// Waits until `until`, or fails when that passes the wait bound (rate_limited)
// or the client's deadline (timeout).
async function waitUntil(until, deadline, clientDeadline, route) {
  const wait = until - Date.now();
  if (wait <= 0) return;
  if (clientDeadline !== null && until > clientDeadline) throw expired(route);
  if (until > deadline) throw new OpError("rate_limited", `Discord rate limit on ${route.split("/")[1]} outlasted the wait bound`);
  await sleep(wait);
}

async function send(method, url, headers, payload, { isCreatedMessage = false } = {}) {
  const beforeMs = Date.now();
  const res = await fetch(url.href, { method, headers, body: payload });
  const afterMs = Date.now();
  const text = res.status === 204 ? "" : await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { message: text };
  }
  const dateHeader = res.headers.get("date");
  const createdTimestamp = isCreatedMessage && res.ok && typeof parsed?.timestamp === "string"
    ? parsed.timestamp
    : null;
  notifyResponseObservers({
    localMidMs: Math.round((beforeMs + afterMs) / 2),
    dateHeader,
    createdTimestamp,
  });
  return { res, parsed };
}

async function sendWithinLimits(method, route, url, headers, payload, deadline, clientDeadline, settings, options) {
  const key = routeKey(method, route);
  for (;;) {
    await waitUntil(globalResetAt, deadline, clientDeadline, route);
    await waitUntil(bucketResets.get(bucketId(key, route)) ?? 0, deadline, clientDeadline, route);
    if (clientDeadline !== null && Date.now() >= clientDeadline) throw expired(route);
    const { res, parsed } = await send(method, url, headers, payload, options);
    const hash = res.headers.get("x-ratelimit-bucket");
    if (hash) bucketHashes.set(key, hash);
    const bucket = bucketId(key, route);
    const resetAfter = seconds(res.headers.get("x-ratelimit-reset-after"));
    if (res.headers.get("x-ratelimit-remaining") === "0" && resetAfter !== null) {
      bucketResets.set(bucket, Date.now() + resetAfter);
    } else {
      bucketResets.delete(bucket);
    }
    if (res.status !== 429) {
      if (!res.ok) throw new DiscordError(res.status, parsed);
      return parsed;
    }
    const retryMs = seconds(parsed?.retry_after) ?? seconds(res.headers.get("retry-after")) ?? settings.fallbackRetryMs;
    const retryAt = Date.now() + retryMs;
    if (parsed?.global === true || res.headers.get("x-ratelimit-global") === "true") {
      globalResetAt = Math.max(globalResetAt, retryAt);
    } else {
      bucketResets.set(bucket, Math.max(bucketResets.get(bucket) ?? 0, retryAt));
    }
  }
}

// A FormData `body` is sent as multipart (fetch sets its boundary); anything else as JSON.
async function discordRequest(method, route, { token, body, query } = {}) {
  const settings = rateLimitSettings();
  const deadline = Date.now() + settings.maxWaitMs;
  const clientDeadline = currentDeadline();
  const url = new URL(`${API}${route}`);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));
  const headers = {};
  if (token) headers.Authorization = `Bot ${token}`;
  const multipart = body instanceof FormData;
  if (body !== undefined && !multipart) headers["Content-Type"] = "application/json";
  const payload = body === undefined || multipart ? body : JSON.stringify(body);
  const isCreatedMessage = method === "POST"
    && !(body && typeof body === "object" && !multipart && body.enforce_nonce)
    && (/^\/channels\/[^/]+\/messages$/.test(route) || /^\/webhooks\/[^/]+\/[^/]+$/.test(route));
  // One request at a time per route, in arrival order.
  const key = routeKey(method, route);
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(() => sendWithinLimits(
    method, route, url, headers, payload, deadline, clientDeadline, settings, { isCreatedMessage },
  ));
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

module.exports = { DEFAULT_RATE_LIMIT, DiscordError, currentDeadline, discordRequest, majorParameter, onDiscordResponse, rateLimitSettings, routeKey, withDeadline };
