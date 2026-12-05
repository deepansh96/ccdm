const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const { resolveBotUser } = require("./fake-discord-bots.cjs");
const { replaceStateFile, withStateLock } = require("./state-lock.cjs");

const stateDir = process.env.CCDM_TEST_DISCORD_STATE || process.env.CCDM_TEST_STATE;
const stateFile = stateDir ? path.join(stateDir, "state.json") : null;
let clientCounter = 0;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readState() {
  if (!stateFile || !fs.existsSync(stateFile)) return {};
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}

function writeState(state) {
  if (!stateDir || !stateFile) return;
  const tmp = path.join(stateDir, `.state.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  replaceStateFile(tmp, stateFile);
}

function updateState(updater) {
  withStateLock(stateDir, () => {
    const state = readState();
    state.fixtures ||= {};
    state.fixtures.discord ||= {};
    if (updater(state) !== false) writeState(state);
  });
}

function fixtureChannel(id, overrides = {}) {
  const discord = readState().fixtures?.discord ?? {};
  const raw = { ...(discord.channels ?? []).find(channel => channel.id === id),
    ...discord.threads?.[id], ...overrides };
  const guildId = raw.guildId ?? raw.guild_id ?? "guild-id";
  return {
    type: raw.type ?? 0,
    guildId,
    guild: {
      id: guildId,
      roles: {
        everyone: { id: guildId, name: "@everyone" },
      },
    },
    parentId: raw.parentId ?? raw.parent_id ?? null,
    isThread() { return [10, 11, 12].includes(this.type); },
    ...([10, 11, 12].includes(raw.type) ? fixtureThread({ ...raw, id }) : {}),
    id,
    name: raw.name ?? `channel-${id}`,
    permissionsFor(member) {
      const current = readState().fixtures?.discord || {};
      if (current.guildUnavailable) {
        // Mirrors discord.js when the guild's roles are not cached.
        throw new TypeError("Cannot read properties of undefined (reading 'permissions')");
      }
      const userId = typeof member === "string" ? member : member?.id;
      const denied = [
        ...(current.permissionDenials?.[userId] || []),
        ...(current.channelPermissionDenials?.[id]?.[userId] || []),
      ];
      if (userId === guildId) {
        const canView = (current.everyoneCanViewChannels || []).includes(id) || Boolean(raw.everyoneCanView);
        return {
          has(permission) {
            if (permission === "ViewChannel") return canView && !denied.includes(permission);
            return !denied.includes(permission);
          },
        };
      }
      return { has(permission) {
        return !denied.includes(permission);
      } };
    },
    async send(content) {
      const failure = readState().fixtures?.discord?.failures?.send;
      if (failure) {
        updateState((state) => {
          state.fixtures.discord.sendFailures ||= [];
          state.fixtures.discord.sendFailures.push({ channelId: id, content });
        });
        throw new Error(failure);
      }
      updateState((state) => {
        state.fixtures.discord.sends ||= [];
        state.fixtures.discord.sends.push({ channelId: id, content });
      });
      return { id: `sent-${Date.now()}`, content };
    },
    async sendTyping() {
      updateState((state) => {
        state.fixtures.discord.typing ||= [];
        state.fixtures.discord.typing.push({ channelId: id });
      });
    },
  };
}

function attachmentMap(entries = []) {
  const map = new Map();
  for (const entry of entries) {
    map.set(entry.id ?? entry.url, entry);
  }
  map.values = map.values.bind(map);
  return map;
}

// Like Discord's `referenced_message.author`: who wrote the message a native
// reply points at. A webhook message's author is the webhook; a message the
// fake created without one was sent by this gateway's bot.
function repliedUser(client, raw) {
  if (!raw.replyTo) return null;
  const discord = readState().fixtures?.discord ?? {};
  const injected = (discord.injectedMessages ?? []).find(message => message.id === raw.replyTo);
  if (injected) return { id: injected.webhookId ?? injected.author?.id, bot: Boolean(injected.webhookId || injected.author?.bot) };
  const sent = (discord.messages ?? []).find(message => message.id === raw.replyTo);
  if (sent) return { id: sent.webhookId ?? sent.authorId ?? client.user.id, bot: true };
  for (const history of Object.values(discord.history ?? {})) {
    const seeded = Array.isArray(history) && history.find(message => message.id === raw.replyTo);
    if (seeded) return { id: seeded.webhook_id ?? seeded.author?.id, bot: Boolean(seeded.author?.bot) };
  }
  return null;
}

function discordClockNowMs(state = null) {
  const discord = (state ?? readState()).fixtures?.discord;
  if (Number.isFinite(discord?.clockNowMs)) return discord.clockNowMs;
  if (Number.isFinite(discord?.clockOffsetMs)) return Date.now() + discord.clockOffsetMs;
  return Date.now();
}

function fixtureMessage(client, raw) {
  return {
    attachments: attachmentMap(raw.attachments),
    author: {
      bot: raw.author?.bot ?? false,
      id: raw.author?.id ?? "allowed-user-id",
      username: raw.author?.username ?? "Allowed User",
    },
    channel: fixtureChannel(raw.channelId, {
      ...(raw.channelType !== undefined ? { type: raw.channelType } : {}),
      ...(raw.parentId ? { parentId: raw.parentId } : {}),
    }),
    channelId: raw.channelId,
    client,
    components: raw.components ?? [],
    content: raw.content ?? "",
    createdTimestamp: raw.createdTimestamp ?? discordClockNowMs(),
    editedTimestamp: raw.editedTimestamp ?? null,
    flags: raw.flags ?? 0,
    id: raw.id,
    type: raw.type ?? 0,
    reference: raw.replyTo ? { channelId: raw.channelId, messageId: raw.replyTo } : null,
    mentions: { repliedUser: repliedUser(client, raw) },
    webhookId: raw.webhookId ?? null,
    reactions: {
      cache: new Map([
        [
          "⏳",
          {
            users: {
              async remove(userId) {
                updateState((state) => {
                  state.fixtures.discord.reactionRemovals ||= [];
                  state.fixtures.discord.reactionRemovals.push({ messageId: raw.id, userId });
                });
              },
            },
          },
        ],
      ]),
    },
    async react(emoji) {
      updateState((state) => {
        state.fixtures.discord.reactions ||= [];
        state.fixtures.discord.reactions.push({ emoji, messageId: raw.id });
      });
    },
  };
}

function fixtureReaction(client, raw) {
  const message = {
    author: {
      bot: raw.message?.author?.bot ?? true,
      id: raw.message?.author?.id ?? client.user.id,
      username: raw.message?.author?.username ?? "Fixture Bot",
    },
    channel: fixtureChannel(raw.channelId),
    channelId: raw.channelId,
    content: raw.message?.content ?? "",
    id: raw.messageId,
    partial: raw.message?.partial ?? false,
    // A partial message knows nothing of its webhook until fetched.
    webhookId: raw.message?.partial ? null : raw.message?.webhookId ?? null,
    async fetch() {
      this.partial = false;
      this.webhookId = raw.message?.webhookId ?? null;
      return this;
    },
  };
  const reaction = {
    emoji: { name: raw.emoji },
    message,
    partial: raw.partial ?? false,
    async fetch() {
      this.partial = false;
      return this;
    },
  };
  const user = {
    bot: raw.user?.bot ?? false,
    globalName: raw.user?.globalName,
    id: raw.user?.id ?? "allowed-user-id",
    partial: raw.user?.partial ?? false,
    username: raw.user?.username ?? "Allowed User",
    async fetch() {
      this.partial = false;
      return this;
    },
  };
  return { reaction, user };
}

function fixtureInteraction(client, raw) {
  const channel = fixtureChannel(raw.channelId, {
    ...(raw.channelType !== undefined ? { type: raw.channelType } : {}),
    ...(raw.parentId ? { parentId: raw.parentId } : {}),
  });
  return {
    id: raw.id,
    token: raw.token,
    applicationId: raw.applicationId ?? client.user.id,
    type: raw.type ?? 3,
    componentType: raw.componentType ?? 2,
    customId: raw.customId ?? "",
    channelId: raw.channelId,
    guildId: raw.guildId ?? channel.guildId ?? "guild-id",
    channel,
    user: {
      id: raw.user?.id ?? "owner-id",
      username: raw.user?.username ?? "Owner",
      bot: Boolean(raw.user?.bot),
    },
    member: raw.member ?? null,
    message: {
      id: raw.messageId,
      channelId: raw.channelId,
    },
    isButton() { return this.type === 3 && this.componentType === 2; },
    isMessageComponent() { return this.type === 3; },
  };
}

// A Gateway thread channel: type 11 is a public thread and 12 a private one.
// `parent` stands in for discord.js's cached parent channel, whose type is 0
// for a text channel and 15 for a forum.
function fixtureThread(raw) {
  return {
    archived: raw.archived ?? false,
    archiveTimestamp: raw.archiveTimestamp ? Date.parse(raw.archiveTimestamp) : null,
    autoArchiveDuration: raw.autoArchiveDuration ?? 1440,
    id: raw.id,
    name: raw.name ?? `thread-${raw.id}`,
    ownerId: raw.ownerId ?? null,
    parent: raw.parentId ? { id: raw.parentId, type: raw.parentType ?? 0 } : null,
    parentId: raw.parentId ?? null,
    type: raw.type ?? 11,
    isThread() { return [10, 11, 12].includes(this.type); },
  };
}

class Client extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.user = { id: "fixture-bot-user-id", username: "fixture-bot", tag: "fixture-bot#0001", bot: true };
    this._poller = null;
    this._ready = false;
    this._destroyed = false;
    this._token = null;
    this._clientId = null;
    this.channels = {
      cache: {
        get: (id) => {
          updateState((state) => {
            state.fixtures.discord.channelCacheGets ||= [];
            state.fixtures.discord.channelCacheGets.push({ id });
          });
          const state = readState();
          if (state.fixtures?.discord?.channelCacheMiss) return undefined;
          return fixtureChannel(id);
        },
      },
      fetch: async (id) => {
        updateState((state) => {
          state.fixtures.discord.channelFetches ||= [];
          state.fixtures.discord.channelFetches.push({ id, ready: this._ready });
        });
        // Like discord.js before ready: with no guild cached yet, a thread
        // channel cannot be built, and the fetch answers null.
        if (!this._ready) return null;
        const state = readState();
        // `missingChannels`: Discord answers Unknown Channel, as discord.js raises it.
        if ((state.fixtures?.discord?.missingChannels ?? []).includes(id)) {
          throw Object.assign(new Error("Unknown Channel"), { status: 404, code: 10003 });
        }
        const failure = state.fixtures?.discord?.failures?.channelFetch;
        if (failure) throw new Error(failure);
        if (state.fixtures?.discord?.channelFetchNull) return null;
        return fixtureChannel(id);
      },
    };
  }

  login(token) {
    if (typeof token !== "string" || !token.trim()) {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({
          op: "gateway.login",
          reason: "token must be a non-empty string",
        });
      });
      return Promise.reject(new Error("Invalid token"));
    }
    let botUser;
    updateState((state) => {
      state.fixtures.discord.logins ||= [];
      state.fixtures.discord.logins.push({ token });
      botUser = resolveBotUser(state, token);
      this.user = { ...botUser };
      this._token = token;
      this._destroyed = false;
      this._clientId = `${botUser.id}#${process.pid}-${++clientCounter}`;

      state.fixtures.discord.activeClients ||= {};
      const live = (state.fixtures.discord.activeClients[botUser.id] ?? []).filter((entry) => isPidAlive(entry.pid));
      const hadLiveSession = live.length > 0;
      const currentSeq = Number(state.fixtures.discord.eventSeq) || 0;
      state.fixtures.discord.clientCursors ||= {};
      if (!state.fixtures.discord.clientCursors[botUser.id]) {
        // First login of this bot user: receive pre-seeded injected events,
        // and only bot-to-bot events posted from this point onward.
        state.fixtures.discord.clientCursors[botUser.id] = {
          injectedSinceSeq: 0,
          botSinceSeq: currentSeq,
        };
      } else if (!hadLiveSession) {
        // Re-login after this bot had no live client (restart): do not replay
        // gateway events that occurred while offline.
        state.fixtures.discord.clientCursors[botUser.id] = {
          injectedSinceSeq: currentSeq,
          botSinceSeq: currentSeq,
        };
      }
      live.push({ pid: process.pid, clientId: this._clientId });
      state.fixtures.discord.activeClients[botUser.id] = live;
    });
    const failure = readState().fixtures?.discord?.failures?.login;
    if (failure) {
      updateState((state) => {
        const list = state.fixtures.discord.activeClients?.[botUser.id];
        if (Array.isArray(list)) {
          state.fixtures.discord.activeClients[botUser.id] = list.filter((entry) => entry.clientId !== this._clientId);
        }
      });
      return Promise.reject(new Error(failure));
    }
    // `readyDelayMs`: how long the gateway takes to be ready after login
    // (a real one takes seconds; a restarted Router listens meanwhile).
    const delay = Number(readState().fixtures?.discord?.readyDelayMs) || 5;
    setTimeout(() => {
      if (this._destroyed) return;
      updateState((state) => {
        state.fixtures.discord.ready ||= [];
        state.fixtures.discord.ready.push({ tag: this.user.tag, userId: this.user.id });
      });
      this._ready = true;
      // discord.js 14.22+ emits both names; v15 drops `ready`.
      this.emit("ready");
      this.emit("clientReady");
      this._startPolling();
    }, delay);
    return Promise.resolve(token);
  }

  // A logged-in client going away is recorded with when it happened, so tests
  // can order it against other events (root's Router hello, say).
  destroy() {
    this._destroyed = true;
    const hadPoller = Boolean(this._poller);
    if (this._poller) clearInterval(this._poller);
    this._poller = null;
    if (hadPoller || this._clientId) {
      updateState((state) => {
        if (hadPoller) {
          state.fixtures.discord.destroys ||= [];
          state.fixtures.discord.destroys.push({ pid: process.pid, at: new Date().toISOString() });
        }
        if (this._clientId && state.fixtures.discord.activeClients?.[this.user.id]) {
          state.fixtures.discord.activeClients[this.user.id] = state.fixtures.discord.activeClients[this.user.id]
            .filter((entry) => entry.clientId !== this._clientId);
        }
      });
    }
  }

  _startPolling() {
    if (this._poller) return;
    const userId = this.user.id;
    let idleStatKey = null;
    const currentStatKey = () => {
      if (!stateFile) return null;
      try {
        const st = fs.statSync(stateFile, { bigint: true });
        return `${st.ino}:${st.size}:${st.mtimeNs}`;
      } catch {
        return null;
      }
    };
    const isEligible = (entry, sinceSeq) => {
      if (!entry) return false;
      if (entry.excludeUserId === userId) return false;
      if (entry.targetUserId && entry.targetUserId !== userId) return false;
      if (Array.isArray(entry.deliveredTo)) {
        if (entry.deliveredTo.includes(userId)) return false;
      } else if (entry.delivered) {
        return false;
      }
      return entry.seq === undefined || entry.seq > sinceSeq;
    };
    this._poller = setInterval(() => {
      const preKey = currentStatKey();
      if (preKey !== null && preKey === idleStatKey) return;
      let delivered = null;
      let deliveredUpdate = null;
      let deliveredReaction = null;
      let deliveredGateway = null;
      let deliveredThread = null;
      let deliveredInteraction = null;
      updateState((state) => {
        const discord = state.fixtures.discord;
        if (discord.gatewayDown?.[userId]) {
          idleStatKey = currentStatKey();
          return false;
        }
        const cursor = discord.clientCursors?.[userId] ?? { injectedSinceSeq: 0, botSinceSeq: 0 };
        const queues = [
          { kind: "thread", items: discord.injectedThreads ?? [], sinceSeq: cursor.injectedSinceSeq, injected: true },
          { kind: "message", items: discord.injectedMessages ?? [], sinceSeq: cursor.injectedSinceSeq, injected: true },
          { kind: "message", items: discord.gatewayBotMessages ?? [], sinceSeq: cursor.botSinceSeq, injected: false },
          { kind: "messageUpdate", items: discord.gatewayBotMessageUpdates ?? [], sinceSeq: cursor.botSinceSeq, injected: false },
          { kind: "reaction", items: discord.injectedReactions ?? [], sinceSeq: cursor.injectedSinceSeq, injected: true },
          { kind: "reaction", items: discord.gatewayBotReactions ?? [], sinceSeq: cursor.botSinceSeq, injected: false },
          { kind: "interaction", items: discord.injectedInteractions ?? [], sinceSeq: cursor.injectedSinceSeq, injected: true },
          { kind: "gateway", items: discord.injectedGatewayEvents ?? [], sinceSeq: cursor.injectedSinceSeq, injected: true },
        ];
        let best = null;
        for (const queue of queues) {
          const entry = queue.items.find((item) => isEligible(item, queue.sinceSeq));
          if (!entry) continue;
          const seq = entry.seq ?? 0;
          if (!best || seq < best.seq) {
            best = { queue, entry, seq };
          }
        }
        if (!best) {
          idleStatKey = currentStatKey();
          return false;
        }
        idleStatKey = null;
        const { queue, entry } = best;
        (entry.deliveredTo ||= []).push(userId);
        if (queue.injected) entry.delivered = true;

        if (queue.kind === "thread") {
          (discord.deliveredThreads ||= []).push({
            id: entry.id,
            event: entry.event ?? "create",
            clientUserId: userId,
          });
          deliveredThread = { ...entry };
          if (!entry._threadApplied) {
            entry._threadApplied = true;
            if (entry.event === "delete") delete (discord.threads ||= {})[entry.id];
            else (discord.threads ||= {})[entry.id] = { ...entry };
          }
        } else if (queue.kind === "message") {
          (discord.deliveredMessages ||= []).push({
            id: entry.id,
            clientUserId: userId,
            channelId: entry.channelId,
            authorId: entry.author?.id ?? null,
            webhookId: entry.webhookId ?? null,
          });
          delivered = { ...entry };
        } else if (queue.kind === "messageUpdate") {
          deliveredUpdate = { ...entry };
        } else if (queue.kind === "reaction") {
          (discord.deliveredReactions ||= []).push({
            id: entry.id,
            clientUserId: userId,
            channelId: entry.channelId,
            messageId: entry.messageId,
            emoji: entry.emoji,
            userId: entry.user?.id ?? null,
          });
          deliveredReaction = { ...entry };
        } else if (queue.kind === "interaction") {
          (discord.deliveredInteractions ||= []).push({
            id: entry.id,
            clientUserId: userId,
            channelId: entry.channelId,
            messageId: entry.messageId,
            customId: entry.customId,
            userId: entry.user?.id ?? null,
          });
          deliveredInteraction = { ...entry };
        } else if (queue.kind === "gateway") {
          (discord.deliveredGatewayEvents ||= []).push({
            event: entry.event,
            clientUserId: userId,
          });
          deliveredGateway = entry.event;
        }
      });
      if (deliveredThread?.event === "update") {
        this.emit("threadUpdate", fixtureThread(deliveredThread.previous), fixtureThread(deliveredThread));
      } else if (deliveredThread?.event === "delete") {
        this.emit("threadDelete", fixtureThread(deliveredThread));
      } else if (deliveredThread) {
        this.emit("threadCreate", fixtureThread(deliveredThread), deliveredThread.newlyCreated ?? true);
      } else if (delivered) {
        this.emit("messageCreate", fixtureMessage(this, delivered));
      } else if (deliveredUpdate) {
        const oldMsg = fixtureMessage(this, { ...deliveredUpdate, content: deliveredUpdate.oldContent ?? "", editedTimestamp: null });
        const newMsg = fixtureMessage(this, deliveredUpdate);
        this.emit("messageUpdate", oldMsg, newMsg);
      } else if (deliveredReaction) {
        const { reaction, user } = fixtureReaction(this, deliveredReaction);
        this.emit("messageReactionAdd", reaction, user);
      } else if (deliveredInteraction) {
        this.emit("interactionCreate", fixtureInteraction(this, deliveredInteraction));
      } else if (deliveredGateway) {
        this.emit(deliveredGateway, 0);
      }
    }, 25);
    this._poller.unref();
  }
}

const GatewayIntentBits = {
  GuildMessages: 2,
  Guilds: 1,
  GuildMessageReactions: 8,
  MessageContent: 4,
};

const Partials = {
  Message: "MESSAGE",
  Reaction: "REACTION",
  User: "USER",
};

module.exports = {
  Client,
  GatewayIntentBits,
  Partials,
};
