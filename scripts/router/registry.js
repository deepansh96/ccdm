"use strict";

// Routing table derived from registry.json. Neither Claude nor Codex has a pool
// mode, so every registered project is routed whatever its `transport`. Root's
// channels and allowed users come from the registry too.
const { randomBytes } = require("node:crypto");
const { watch } = require("node:fs");
const { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } = require("node:fs/promises");
const path = require("node:path");

const { removeDirWithRetry, renameWithRetry } = require("../platform/atomic.js");
const { makeFilePrivate } = require("../platform/privacy.js");
const { processAlive, processIdentity } = require("../platform/process.js");
const { envMs } = require("./deadlines.js");

// How long registry writes must settle before a reload.
const DEFAULT_RELOAD_DEBOUNCE_MS = 250;
// A project's session provider: Claude Code, Codex, or Gemini through agy.
const PROJECT_TYPES = ["claude", "codex", "gemini"];
const DEFAULT_AGENT_MESSAGE_LIMITS = Object.freeze({
  depth: 3,
  requests_per_hour: 20,
  open_requests: 5,
  max_characters: 4000,
});
const AGENT_MESSAGE_LIMIT_KEYS = new Set(Object.keys(DEFAULT_AGENT_MESSAGE_LIMITS));
const DEFAULT_AGENT_MESSAGE_POLICY = Object.freeze({
  allow_all_local: false,
  allow_all_peers: false,
});
const AGENT_MESSAGE_POLICY_KEYS = new Set(Object.keys(DEFAULT_AGENT_MESSAGE_POLICY));

// On Windows an open can fail for a moment while a writer replaces the file. A
// reload that gave up there would keep a stale routing table.
async function readRegistry(file) {
  const deadline = performance.now() + RENAME_BUDGET_MS;
  for (let backoff = 1; ; backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)) {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (!WIN32 || !SHARING_ERRORS.has(error.code) || performance.now() >= deadline) throw error;
      await sleep(backoff);
    }
  }
}

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = value => typeof value === "string" && value.trim() !== "";
const isId = value => isNonEmptyString(value) || (Number.isInteger(value) && value > 0);
const PEER_LABEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const isPeerLabel = value => typeof value === "string" && PEER_LABEL_RE.test(value);
// The CLI checks digits only on purpose (human input); the Router accepts what the registry already holds.
const isPeerId = value => (typeof value === "string" && /^[\w-]+$/.test(value)) || (Number.isInteger(value) && value > 0);

function parsePeerPair(value) {
  if (typeof value !== "string") return null;
  const colon = value.indexOf(":");
  if (colon <= 0 || colon !== value.lastIndexOf(":")) return null;
  const label = value.slice(0, colon);
  const project = value.slice(colon + 1);
  if (!isPeerLabel(label)) return null;
  if (!project || project === "root" || /[\s/]/.test(project)) return null;
  return { label, project };
}

function peerLabelForBot(table, botUserId, ownBotId = null) {
  if (!table?.peerByBotUserId || !botUserId) return null;
  const id = String(botUserId);
  if (ownBotId && id === String(ownBotId)) return null;
  return table.peerByBotUserId.get(id) ?? null;
}

// How scripts/guest-access.js lets a guest into a project channel, set by the
// top-level `guest_mode`. Absent or "roles": one guest role per project.
// "member-overwrites": per-member channel overwrites and no role, for a bot
// without server-wide Manage Roles. "none": no new guests on this registry.
const GUEST_MODES = ["roles", "member-overwrites", "none"];
const guestModeProblem = value => (value == null || GUEST_MODES.includes(value) ? null
  : 'guest_mode must be "roles", "member-overwrites" or "none"');

function hasPeerSettings(registry) {
  if (isObject(registry.peers) && Object.keys(registry.peers).length > 0) return true;
  if (isNonEmptyString(registry.peer_channel_id)
    || (Number.isInteger(registry.peer_channel_id) && registry.peer_channel_id > 0)) {
    return true;
  }
  if (isObject(registry.projects)) {
    for (const project of Object.values(registry.projects)) {
      if (isObject(project) && Array.isArray(project.agent_message_accepts) && project.agent_message_accepts.length > 0) {
        return true;
      }
    }
  }
  return false;
}

// Rejects a registry the Router cannot route safely, so a reload keeps the
// last good table instead of publishing (and revoking sessions over) a
// half-understood one: the owner, collection types, each project's channel,
// and one owner per channel.
function validateRegistry(registry) {
  const problems = [];
  if (!isObject(registry)) throw new Error("invalid registry: the top level must be a JSON object");
  if (!isId(registry.discord_user_id)) problems.push("discord_user_id (the owner) must be a Discord ID");
  if (registry.guild_id != null && !isId(registry.guild_id)) problems.push("guild_id must be a Discord ID");
  if (guestModeProblem(registry.guest_mode)) problems.push(guestModeProblem(registry.guest_mode));
  for (const field of ["root_channels", "root_allowed_user_ids"]) {
    if (registry[field] != null && !(Array.isArray(registry[field]) && registry[field].every(isId))) {
      problems.push(`${field} must be a list of Discord IDs`);
    }
  }
  if (registry.agent_message_limits !== undefined) {
    if (!isObject(registry.agent_message_limits)) {
      problems.push("agent_message_limits must be an object of positive integers");
    } else {
      for (const [key, value] of Object.entries(registry.agent_message_limits)) {
        if (!AGENT_MESSAGE_LIMIT_KEYS.has(key)) {
          problems.push(`agent_message_limits: unknown key ${key}`);
        } else if (!Number.isInteger(value) || value < 1) {
          problems.push(`agent_message_limits.${key} must be a positive integer`);
        }
      }
    }
  }
  if (registry.agent_message_policy !== undefined) {
    if (!isObject(registry.agent_message_policy)) {
      problems.push("agent_message_policy must be an object of booleans");
    } else {
      for (const [key, value] of Object.entries(registry.agent_message_policy)) {
        if (!AGENT_MESSAGE_POLICY_KEYS.has(key)) {
          problems.push(`agent_message_policy: unknown key ${key}`);
        } else if (typeof value !== "boolean") {
          problems.push(`agent_message_policy.${key} must be a boolean`);
        }
      }
    }
  }
  const peerSettings = hasPeerSettings(registry);
  let ownLabel = null;
  if (registry.machine !== undefined && !isObject(registry.machine)) {
    problems.push("machine must be an object");
  } else if (isObject(registry.machine) && isPeerLabel(registry.machine.label)) {
    ownLabel = registry.machine.label;
  } else if (peerSettings) {
    problems.push("machine.label must match ^[a-z0-9][a-z0-9-]{0,31}$");
  }
  let peerChannelId = null;
  if (registry.peer_channel_id !== undefined) {
    if (!isPeerId(registry.peer_channel_id)) {
      problems.push("peer_channel_id must be a Discord ID");
    } else {
      peerChannelId = String(registry.peer_channel_id);
    }
  }
  if (registry.peers !== undefined) {
    if (!isObject(registry.peers)) {
      problems.push("peers must be an object keyed by peer label");
    } else {
      const peerEntries = Object.entries(registry.peers);
      if (peerEntries.length > 0) {
        if (!ownLabel) problems.push("peers requires machine.label");
        if (!peerChannelId) problems.push("peers requires peer_channel_id");
      }
      const seenPeerBots = new Map();
      for (const [label, entry] of peerEntries) {
        if (!isPeerLabel(label)) {
          problems.push(`peers.${label}: peer label must match ^[a-z0-9][a-z0-9-]{0,31}$`);
        } else if (ownLabel && label === ownLabel) {
          problems.push(`peers.${label}: peer label must not equal machine.label`);
        }
        if (!isObject(entry)) {
          problems.push(`peers.${label} must be an object`);
          continue;
        }
        if (!isPeerId(entry.bot_user_id)) {
          problems.push(`peers.${label}: bot_user_id must be a Discord ID`);
          continue;
        }
        const botUserId = String(entry.bot_user_id);
        const other = seenPeerBots.get(botUserId);
        if (other) {
          problems.push(`peers.${label}: bot_user_id ${botUserId} is already used by peer ${other}`);
        } else {
          seenPeerBots.set(botUserId, label);
        }
      }
    }
  }
  if (!isObject(registry.projects)) problems.push("projects must be an object keyed by project name");
  const owners = new Map((Array.isArray(registry.root_channels) ? registry.root_channels : [])
    .filter(isId).map(id => [String(id), "root"]));
  for (const [name, project] of Object.entries(isObject(registry.projects) ? registry.projects : {})) {
    if (!isObject(project)) {
      problems.push(`project ${name} must be an object`);
      continue;
    }
    if (!isId(project.channel_id)) problems.push(`project ${name}: channel_id must be a Discord ID`);
    if (project.type != null && !PROJECT_TYPES.includes(project.type)) {
      problems.push(`project ${name}: type must be "claude", "codex" or "gemini"`);
    }
    if (project.webhook_id != null && !isId(project.webhook_id)) problems.push(`project ${name}: webhook_id must be a Discord ID`);
    if (project.guest_user_ids != null && !(Array.isArray(project.guest_user_ids) && project.guest_user_ids.every(isId))) {
      problems.push(`project ${name}: guest_user_ids must be a list of Discord IDs`);
    }
    if (project.agent_message_targets !== undefined
      && !(Array.isArray(project.agent_message_targets) && project.agent_message_targets.every(isNonEmptyString))) {
      problems.push(`project ${name}: agent_message_targets must be a list of non-empty strings`);
    }
    if (project.agent_message_accepts !== undefined
      && !(Array.isArray(project.agent_message_accepts) && project.agent_message_accepts.every(isNonEmptyString))) {
      problems.push(`project ${name}: agent_message_accepts must be a list of non-empty strings`);
    }
    if (!isId(project.channel_id)) continue;
    const channel = String(project.channel_id);
    const other = owners.get(channel);
    if (other) problems.push(`project ${name}: channel_id is already ${other === "root" ? "a root channel" : `project ${other}'s channel`}`);
    else owners.set(channel, name);
  }
  if (peerChannelId) {
    const other = owners.get(peerChannelId);
    if (other) {
      problems.push(`peer_channel_id is already ${other === "root" ? "a root channel" : `project ${other}'s channel`}`);
    }
  }
  if (problems.length) throw new Error(`invalid registry: ${problems.join("; ")}`);
}

function buildRoutingTable(registry) {
  validateRegistry(registry);
  const rawMachineLabel = isObject(registry.machine) ? registry.machine.label : undefined;
  const machineLabel = isPeerLabel(rawMachineLabel) ? rawMachineLabel : null;
  const hasLegacyLabel = rawMachineLabel !== undefined && rawMachineLabel !== null
    && (typeof rawMachineLabel !== "string" || rawMachineLabel.trim() !== "");
  const legacyMachineLabel = !machineLabel && hasLegacyLabel ? String(rawMachineLabel) : null;
  const peerChannelId = registry.peer_channel_id !== undefined ? String(registry.peer_channel_id) : null;
  const peers = new Map();
  const peerByBotUserId = new Map();
  if (isObject(registry.peers)) {
    for (const [label, entry] of Object.entries(registry.peers)) {
      const botUserId = String(entry.bot_user_id);
      peers.set(label, { label, bot_user_id: botUserId });
      peerByBotUserId.set(botUserId, label);
    }
  }
  const channels = new Map();
  const projects = new Map();
  // Every registered project channel: root may act in any.
  const registered = new Map();
  for (const [name, project] of Object.entries(registry.projects)) {
    registered.set(String(project.channel_id), name);
    // A `remote:` project runs on another machine and has no thread sessions.
    const remote = String(project.path || "").startsWith("remote:");
    const accepts = new Set();
    if (!remote) {
      for (const entry of project.agent_message_accepts || []) {
        const pair = parsePeerPair(entry);
        if (pair && pair.label !== machineLabel && peers.has(pair.label)) {
          accepts.add(`${pair.label}:${pair.project}`);
        }
      }
    }
    const route = {
      project: name,
      type: PROJECT_TYPES.includes(project.type) ? project.type : "claude",
      transport: "router",
      channel_id: String(project.channel_id),
      webhook_id: project.webhook_id ? String(project.webhook_id) : null,
      guests: (project.guest_user_ids || []).map(String),
      agent_message_targets: new Set(project.agent_message_targets || []),
      agent_message_accepts: accepts,
      remote,
    };
    channels.set(route.channel_id, route);
    projects.set(name, route);
  }
  return {
    ownerId: registry.discord_user_id ? String(registry.discord_user_id) : null,
    guildId: registry.guild_id ? String(registry.guild_id) : null,
    machineLabel,
    legacyMachineLabel,
    peerChannelId,
    peers,
    peerByBotUserId,
    channels,
    projects,
    registered,
    rootChannels: new Set((registry.root_channels || []).map(String)),
    rootAllowedUserIds: new Set((registry.root_allowed_user_ids || []).map(String)),
    agentMessageLimits: {
      ...DEFAULT_AGENT_MESSAGE_LIMITS,
      ...(isObject(registry.agent_message_limits) ? registry.agent_message_limits : {}),
    },
    agentMessagePolicy: {
      ...DEFAULT_AGENT_MESSAGE_POLICY,
      ...(isObject(registry.agent_message_policy) ? registry.agent_message_policy : {}),
    },
  };
}

async function loadRoutingTable(file) {
  return { ...buildRoutingTable(await readRegistry(file)), loadedAt: new Date().toISOString() };
}

// Reloads the routing table whenever registry.json changes. The directory is
// watched, not the file, so an atomic replace (rename over the file) is seen.
// A registry that fails to load leaves the last good table in place.
function watchRegistry(file, { debounceMs = DEFAULT_RELOAD_DEBOUNCE_MS, onLoad, onError }) {
  const name = path.basename(file);
  let timer = null;
  let loading = Promise.resolve();
  const reload = () => {
    timer = null;
    loading = loading.then(() => loadRoutingTable(file).then(onLoad, onError));
  };
  const watcher = watch(path.dirname(file), (_event, changed) => {
    if (changed && changed !== name) return;
    clearTimeout(timer);
    timer = setTimeout(reload, debounceMs);
  });
  return { close() { clearTimeout(timer); watcher.close(); } };
}

// Every registry read-modify-write, here and in scripts/registry-update.py
// (the shell and Python writers), holds one cross-process lock: a
// `registry.json.lock` directory beside the registry naming its holder's pid
// (`owner`, exactly "<pid>\n") and a nonce unique to that acquisition (`nonce`).
// On Windows, where PIDs are reused quickly, it also names the holder's start
// time (`started`). A lock whose holder died is reclaimed; a live holder is
// waited for up to CCDM_REGISTRY_LOCK_TIMEOUT_MS (default 30 s).
//
// Both implementations follow the same protocol (v2), so they exclude each
// other, and each also excludes code from before v2 still running after an
// update, because `owner` and the lock layout have not changed:
// - A lock directory is built complete under a unique staging name and
//   renamed into place, so the lock never exists without its owner. A rename
//   that fails while a lock exists means "held": POSIX reports ENOTEMPTY or
//   EEXIST, Windows usually EPERM. With no lock at the target the rename is
//   retried for the rename budget, then the error is thrown.
// - A holder releases by renaming its own lock aside, then deleting it, each
//   with retries: on Windows a reader holding `owner` open blocks both for a
//   moment. After the budget it writes a warning naming the lock to stderr and
//   the update still resolves; a lock is never left behind silently.
// - Liveness is processAlive (scripts/platform/process.js), given the `started`
//   read with the lock instance. A lock without `started` is judged by PID.
// - The registry is committed by a rename with the same retries.
// - A dead holder's lock is removed only by the one waiter that owns the
//   reclaim claim for that lock instance: `<lock>.reclaim-<key>`, itself a
//   lock built the same way, keyed by the dead lock's nonce (or, for a lock
//   written before nonces, its pid and inode). The claimant rechecks that the
//   lock is still that dead instance before moving it aside. A dead instance
//   is never released by its holder and only its claimant removes it, so the
//   check cannot go stale, and a waiter that saw the dead owner too late finds
//   a different instance and leaves it alone. A claim whose claimant died is
//   reclaimed the same way.
const WIN32 = process.platform === "win32";
const LOCK_POLL_MS = 10;
// Claims of claims, if claimants keep dying, before a waiter just waits.
const MAX_RECLAIM_DEPTH = 4;
// renameWithRetry's budget and largest backoff.
const RENAME_BUDGET_MS = 2000;
const MAX_BACKOFF_MS = 50;
// A commit gets longer on Windows: retries that wake with a busy reader can
// fail for the whole normal budget, and giving up here would lose the change.
const COMMIT_BUDGET_MS = WIN32 ? 10000 : RENAME_BUDGET_MS;
// How often a waiter opens the files inside a held lock. On Windows an open
// file blocks the holder's release, so waiters must not poll them constantly.
const HOLDER_CHECK_MS = WIN32 ? 200 : 0;
const SHARING_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
const LOCK_HELD_ERRORS = new Set(WIN32
  ? [...SHARING_ERRORS, "ENOTEMPTY", "EEXIST"]
  : ["ENOTEMPTY", "EEXIST"]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function lockTimeoutMs() {
  return envMs("CCDM_REGISTRY_LOCK_TIMEOUT_MS", 30000, { allowZero: true });
}

const uniqueSuffix = () => `${process.pid}-${randomBytes(8).toString("hex")}`;
const readTrimmed = file => readFile(file, "utf8").then(text => text.trim(), () => null);
// Anything but "not there" counts as there: a lock being deleted cannot be read.
const pathExists = file => stat(file).then(() => true, error => error.code !== "ENOENT");

function warnNotRemoved(dir, error) {
  process.stderr.write(`registry lock: ${dir} could not be removed: ${error.message}\n`);
}

// The lock instance at `dir`: its holder's pid and start time (null when not
// recorded), and a key naming that instance alone. Null when there is none, or
// it changed while being read.
async function lockInstance(dir) {
  const before = await stat(dir, { bigint: true }).catch(() => null);
  if (!before) return null;
  const nonce = await readTrimmed(path.join(dir, "nonce"));
  const owner = await readTrimmed(path.join(dir, "owner"));
  const started = await readTrimmed(path.join(dir, "started"));
  const after = await stat(dir, { bigint: true }).catch(() => null);
  if (owner === null || !after || after.ino !== before.ino || await readTrimmed(path.join(dir, "nonce")) !== nonce) return null;
  const pid = /^\d+$/.test(owner) ? Number(owner) : 0;
  return { pid, started: /^\d+$/.test(started ?? "") ? started : null, key: nonce ? `n${nonce}` : `p${pid}-i${after.ino}` };
}

// The key of the instance at `dir` if its holder is dead, else null.
async function deadKey(dir) {
  const instance = await lockInstance(dir);
  return instance && !processAlive(instance.pid, instance.started) ? instance.key : null;
}

// Renames the complete `staging` onto `target`; false while `target` is held.
async function publishLock(staging, target) {
  const deadline = performance.now() + RENAME_BUDGET_MS;
  for (let backoff = 1; ; backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)) {
    try {
      await rename(staging, target);
      return true;
    } catch (error) {
      if (!LOCK_HELD_ERRORS.has(error.code)) throw error;
      if (await pathExists(target)) return false;
      if (performance.now() >= deadline) throw error;
      await sleep(backoff);
    }
  }
}

function removeStaging(staging) {
  return removeDirWithRetry(staging).catch(error => warnNotRemoved(staging, error));
}

// Creates `target` owned by this process; its nonce, or null while held.
async function createOwned(target) {
  const nonce = randomBytes(16).toString("hex");
  const { startedAt } = processIdentity();
  const staging = `${target}.new-${uniqueSuffix()}`;
  await mkdir(staging, { mode: 0o700 });
  let published;
  try {
    await writeFile(path.join(staging, "owner"), `${process.pid}\n`);
    await writeFile(path.join(staging, "nonce"), `${nonce}\n`);
    if (startedAt !== null) await writeFile(path.join(staging, "started"), `${startedAt}\n`);
    published = await publishLock(staging, target);
  } catch (error) {
    await removeStaging(staging);
    throw error;
  }
  if (published) return nonce;
  await removeStaging(staging);
  return null;
}

// Moves `dir` aside and deletes it. False only when `dir` is still in place.
async function discard(dir) {
  const aside = `${dir}.gone-${uniqueSuffix()}`;
  try {
    await renameWithRetry(dir, aside);
  } catch (error) {
    if (error.code === "ENOENT") return true;
    warnNotRemoved(dir, error);
    return false;
  }
  await removeDirWithRetry(aside).catch(error => warnNotRemoved(aside, error));
  return true;
}

// Removes `target` only while it is still this process's instance `nonce`.
async function removeOwned(target, nonce) {
  const file = path.join(target, "nonce");
  const deadline = performance.now() + RENAME_BUDGET_MS;
  let seen = await readTrimmed(file);
  // On Windows a file can be briefly unreadable; that must not leak the lock.
  while (WIN32 && seen === null && await pathExists(target)) {
    if (performance.now() >= deadline) {
      warnNotRemoved(target, new Error("its nonce cannot be read"));
      return;
    }
    await sleep(LOCK_POLL_MS);
    seen = await readTrimmed(file);
  }
  if (seen === nonce) await discard(target);
}

// Removes the dead instance `key` at `target`, holding its reclaim claim.
// True when this waiter held the claim and the instance is gone either way.
async function reclaim(target, key, depth = 0) {
  const claim = `${target}.reclaim-${key}`;
  const nonce = await createOwned(claim);
  if (!nonce) {
    // Another waiter holds the claim; if it died, clear its claim.
    const claimKey = depth < MAX_RECLAIM_DEPTH ? await deadKey(claim) : null;
    return claimKey !== null && await reclaim(claim, claimKey, depth + 1);
  }
  try {
    return await deadKey(target) !== key || await discard(target);
  } finally {
    await removeOwned(claim, nonce);
  }
}

async function acquireRegistryLock(file) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + lockTimeoutMs();
  let nextHolderCheck = 0;
  for (;;) {
    const nonce = await createOwned(lock);
    if (nonce) return () => removeOwned(lock, nonce);
    if (performance.now() >= nextHolderCheck) {
      nextHolderCheck = performance.now() + HOLDER_CHECK_MS;
      const key = await deadKey(lock);
      if (key !== null && await reclaim(lock, key)) continue;
    }
    await testNoteBlocked();
    if (Date.now() >= deadline) {
      const holder = await readFile(path.join(lock, "owner"), "utf8").then(text => ` (held by pid ${text.trim()})`, () => "");
      throw new Error(`${file} is locked${holder}; retry once the other writer finishes`);
    }
    await sleep(LOCK_POLL_MS);
  }
}

// Runs `action` holding the registry lock.
async function withRegistryLock(file, action) {
  const release = await acquireRegistryLock(file);
  try {
    return await action();
  } finally {
    await release();
  }
}

// Test-only (CCDM_TEST_REGISTRY_HOLD=<path>): the E2E suite overlaps and
// interrupts writers deterministically. The next commit after `<path>.armed`
// appears claims it, writes its pid to `<path>.waiting`, and pauses holding
// the lock, its new registry written but not yet renamed into place, until
// it consumes `<path>.release`. A writer that finds the lock held touches
// `<path>.blocked`.
async function testNoteBlocked() {
  const hold = process.env.CCDM_TEST_REGISTRY_HOLD;
  if (hold) await writeFile(`${hold}.blocked`, `${process.pid}\n`).catch(() => {});
}

async function testHold() {
  const hold = process.env.CCDM_TEST_REGISTRY_HOLD;
  if (!hold) return;
  try {
    await rename(`${hold}.armed`, `${hold}.waiting`);
  } catch {
    return;
  }
  await writeFile(`${hold}.waiting`, `${process.pid}\n`);
  for (;;) {
    try {
      await unlink(`${hold}.release`);
      break;
    } catch {
      await sleep(LOCK_POLL_MS);
    }
  }
  await unlink(`${hold}.waiting`).catch(() => {});
}

// Commits through a unique adjacent temporary file renamed over the registry,
// keeping its mode (registry.json is private), so readers only see whole files.
async function commitRegistry(file, registry) {
  const mode = (await stat(file)).mode & 0o777;
  const temporary = path.join(path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", mode);
  try {
    // Private before it holds anything: Windows ignores the mode above, and
    // the new file would take its directory's access.
    await makeFilePrivate(temporary);
    try {
      await handle.writeFile(`${JSON.stringify(registry, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporary, mode);
    await testHold();
    await renameWithRetry(temporary, file, { budgetMs: COMMIT_BUDGET_MS });
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

// Structured read-modify-write under the registry lock: `updater` (which may
// be async) changes a fresh read, and the result is committed atomically.
async function updateRegistry(file, updater) {
  return withRegistryLock(file, async () => {
    const registry = await readRegistry(file);
    await updater(registry);
    await commitRegistry(file, registry);
    return registry;
  });
}

module.exports = {
  DEFAULT_RELOAD_DEBOUNCE_MS, GUEST_MODES, buildRoutingTable, guestModeProblem,
  loadRoutingTable, parsePeerPair, peerLabelForBot, readRegistry, updateRegistry,
  validateRegistry, watchRegistry, withRegistryLock,
  // For the E2E suite's stale-lock race checks.
  _lockInternals: { deadKey, reclaim },
};
