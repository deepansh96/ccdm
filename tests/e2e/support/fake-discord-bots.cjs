"use strict";

// Shared bot-identity and gateway-sequence helpers for the Local Fake Discord
// (`discord-shim.cjs`, `preload.cjs`, `bridge.js`, `router.js`).

const DEFAULT_BOT_ID = "fixture-bot-user-id";
const DEFAULT_BOT_USERNAME = "fixture-bot";
const DEFAULT_BOT_TAG = "fixture-bot#0001";

function tokenFromAuthorization(authorization) {
  if (typeof authorization !== "string") return null;
  const match = /^Bot\s+(\S.*)$/i.exec(authorization.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
}

function normalizeBotUser(raw, fallbackNumber = 1) {
  const id = String(raw.id);
  const username = raw.username ? String(raw.username) : (fallbackNumber === 1 ? DEFAULT_BOT_USERNAME : `fixture-bot-${fallbackNumber}`);
  const tag = raw.tag ? String(raw.tag) : `${username}#${String(fallbackNumber).padStart(4, "0")}`;
  return { id, username, tag, bot: true };
}

function registerBotUserInState(state, token, botUser) {
  if (typeof token !== "string" || !token.trim()) {
    throw new Error("Bot token must be a non-empty string");
  }
  if (!botUser || typeof botUser.id !== "string" || !botUser.id.trim()) {
    throw new Error("Bot user id must be a non-empty string");
  }
  state.fixtures ||= {};
  state.fixtures.discord ||= {};
  state.fixtures.discord.botUsers ||= {};
  const number = Object.keys(state.fixtures.discord.botUsers).length + 1;
  const normalized = normalizeBotUser(botUser, number);
  state.fixtures.discord.botUsers[token] = normalized;
  return normalized;
}

// Returns the persistent bot user for `token`, assigning one on first sight.
// The first token (or `root-bot-token` when unclaimed) gets the legacy
// `fixture-bot-user-id` identity so single-Router tests stay unchanged.
function resolveBotUser(state, token) {
  if (typeof token !== "string" || !token.trim()) return null;
  state.fixtures ||= {};
  state.fixtures.discord ||= {};
  const botUsers = (state.fixtures.discord.botUsers ||= {});
  if (Object.hasOwn(botUsers, token)) {
    return normalizeBotUser(botUsers[token]);
  }
  const usedIds = new Set(Object.values(botUsers).map((entry) => entry.id));
  if (!usedIds.has(DEFAULT_BOT_ID) && (Object.keys(botUsers).length === 0 || token === "root-bot-token")) {
    const entry = { id: DEFAULT_BOT_ID, username: DEFAULT_BOT_USERNAME, tag: DEFAULT_BOT_TAG, bot: true };
    botUsers[token] = entry;
    return entry;
  }
  let number = 2;
  while (usedIds.has(`${DEFAULT_BOT_ID}-${number}`)) number += 1;
  const entry = {
    id: `${DEFAULT_BOT_ID}-${number}`,
    username: `${DEFAULT_BOT_USERNAME}-${number}`,
    tag: `${DEFAULT_BOT_USERNAME}-${number}#${String(number).padStart(4, "0")}`,
    bot: true,
  };
  botUsers[token] = entry;
  return entry;
}

function nextEventSeq(state) {
  state.fixtures ||= {};
  state.fixtures.discord ||= {};
  state.fixtures.discord.eventSeq = (Number(state.fixtures.discord.eventSeq) || 0) + 1;
  return state.fixtures.discord.eventSeq;
}

function nextPeerToken(state) {
  const botUsers = state.fixtures?.discord?.botUsers ?? {};
  let number = 2;
  while (Object.hasOwn(botUsers, `peer-bot-token-${number}`)) number += 1;
  return `peer-bot-token-${number}`;
}

module.exports = {
  DEFAULT_BOT_ID,
  DEFAULT_BOT_TAG,
  DEFAULT_BOT_USERNAME,
  nextEventSeq,
  nextPeerToken,
  registerBotUserInState,
  resolveBotUser,
  tokenFromAuthorization,
};
