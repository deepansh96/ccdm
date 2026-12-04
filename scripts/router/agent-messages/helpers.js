"use strict";

// Shared pure helpers for the Agent Message modules.
const crypto = require("node:crypto");

const isId = value => typeof value === "string" && /^[\w-]+$/.test(value);
const mintId = prefix => `${prefix}-${crypto.randomBytes(6).toString("hex")}`;

function channelName(channel) {
  return typeof channel?.name === "string" && channel.name.length > 0 ? channel.name : null;
}

module.exports = {
  channelName,
  isId,
  mintId,
};
