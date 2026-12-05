import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const { replaceStateFile, withStateLock } = createRequire(import.meta.url)("./state-lock.cjs");

export const STATE_SCHEMA_VERSION = 1;

function stateDir(explicitStateDir) {
  const dir = explicitStateDir ?? process.env.CCDM_TEST_STATE;
  if (!dir) {
    throw new Error("CCDM_TEST_STATE is required");
  }
  return dir;
}

function stateFile(explicitStateDir) {
  return path.join(stateDir(explicitStateDir), "state.json");
}

function initialState() {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    commands: [],
    diagnostics: {
      cleanupFailures: [],
      logs: [],
      protectedPathViolations: [],
    },
    fixtures: {
      claude: {
        invocations: [],
      },
      curl: {
        requests: [],
        routes: [],
      },
      codex: {
        appServerInvocations: [],
        bridgeInvocations: [],
        protocolEvents: [],
        servers: {},
        stdioInvocations: [],
      },
      discord: {
        attachmentFetches: [],
        attachments: {},
        channelCacheGets: [],
        channelFetches: [],
        channelListFailures: 0,
        channels: [],
        deliveredMessages: [],
        deliveredReactions: [],
        deliveredInteractions: [],
        edits: [],
        failures: {},
        fetches: [],
        injectedInteractions: [],
        injectedMessages: [],
        injectedReactions: [],
        interactionCallbacks: [],
        interactionFollowups: [],
        logins: [],
        malformedRequests: [],
        messageFetches: [],
        messages: [],
        nicknamePatches: [],
        ready: [],
        reactions: [],
        restFailureUses: [],
        restFailures: [],
        restMessages: [],
        inviteDeleteFailures: [],
        inviteDeletes: [],
        inviteTargetJobFetches: [],
        inviteTargetJobStatus: 2,
        invites: [],
        memberRolePut404UserIds: [],
        memberRoleDeletes: [],
        memberRolePuts: [],
        permissionOverwrites: [],
        roleCreates: [],
        roles: [],
        sends: [],
        typing: [],
        uploadFailures: [],
        uploads: [],
      },
      network: {
        blocked: [],
      },
      launchctl: {
        invocations: [],
        loaded: [],
        loadFailuresRemaining: 0,
        unloadFailuresRemaining: 0,
      },
      npm: {
        invocations: [],
      },
      schtasks: {
        definitions: {},
        failures: {},
        invocations: [],
        running: {},
        tasks: [],
      },
      npx: {
        invocations: [],
      },
      processes: [],
      registry: null,
      security: {
        credentials: {},
        invocations: [],
      },
      tmux: {
        sessions: {},
      },
      whisper: {
        failures: {},
        invocations: [],
        transcriptions: {},
      },
    },
    snapshots: [],
  };
}

function normalizeState(value) {
  const base = initialState();
  return {
    ...base,
    ...value,
    schemaVersion: STATE_SCHEMA_VERSION,
    commands: value?.commands ?? [],
    diagnostics: {
      ...base.diagnostics,
      ...(value?.diagnostics ?? {}),
    },
    fixtures: {
      ...base.fixtures,
      ...(value?.fixtures ?? {}),
      claude: {
        ...(value?.fixtures?.claude ?? {}),
        invocations: value?.fixtures?.claude?.invocations ?? [],
      },
      curl: {
        requests: value?.fixtures?.curl?.requests ?? [],
        routes: value?.fixtures?.curl?.routes ?? [],
      },
      codex: {
        appServerInvocations: value?.fixtures?.codex?.appServerInvocations ?? [],
        bridgeInvocations: value?.fixtures?.codex?.bridgeInvocations ?? [],
        protocolEvents: value?.fixtures?.codex?.protocolEvents ?? [],
        servers: value?.fixtures?.codex?.servers ?? {},
        stdioInvocations: value?.fixtures?.codex?.stdioInvocations ?? [],
      },
      discord: {
        ...base.fixtures.discord,
        ...(value?.fixtures?.discord ?? {}),
        attachmentFetches: value?.fixtures?.discord?.attachmentFetches ?? [],
        attachments: value?.fixtures?.discord?.attachments ?? {},
        channelCacheGets: value?.fixtures?.discord?.channelCacheGets ?? [],
        channelFetches: value?.fixtures?.discord?.channelFetches ?? [],
        channelListFailures: value?.fixtures?.discord?.channelListFailures ?? 0,
        channels: value?.fixtures?.discord?.channels ?? [],
        deliveredMessages: value?.fixtures?.discord?.deliveredMessages ?? [],
        deliveredReactions: value?.fixtures?.discord?.deliveredReactions ?? [],
        deliveredInteractions: value?.fixtures?.discord?.deliveredInteractions ?? [],
        edits: value?.fixtures?.discord?.edits ?? [],
        fetches: value?.fixtures?.discord?.fetches ?? [],
        injectedInteractions: value?.fixtures?.discord?.injectedInteractions ?? [],
        injectedMessages: value?.fixtures?.discord?.injectedMessages ?? [],
        injectedReactions: value?.fixtures?.discord?.injectedReactions ?? [],
        interactionCallbacks: value?.fixtures?.discord?.interactionCallbacks ?? [],
        interactionFollowups: value?.fixtures?.discord?.interactionFollowups ?? [],
        logins: value?.fixtures?.discord?.logins ?? [],
        malformedRequests: value?.fixtures?.discord?.malformedRequests ?? [],
        messageFetches: value?.fixtures?.discord?.messageFetches ?? [],
        messages: value?.fixtures?.discord?.messages ?? [],
        nicknamePatches: value?.fixtures?.discord?.nicknamePatches ?? [],
        ready: value?.fixtures?.discord?.ready ?? [],
        reactions: value?.fixtures?.discord?.reactions ?? [],
        restFailureUses: value?.fixtures?.discord?.restFailureUses ?? [],
        restFailures: value?.fixtures?.discord?.restFailures ?? [],
        restMessages: value?.fixtures?.discord?.restMessages ?? [],
        inviteDeleteFailures: value?.fixtures?.discord?.inviteDeleteFailures ?? [],
        inviteDeletes: value?.fixtures?.discord?.inviteDeletes ?? [],
        inviteTargetJobFetches: value?.fixtures?.discord?.inviteTargetJobFetches ?? [],
        inviteTargetJobStatus: value?.fixtures?.discord?.inviteTargetJobStatus ?? 2,
        invites: value?.fixtures?.discord?.invites ?? [],
        memberRolePut404UserIds: value?.fixtures?.discord?.memberRolePut404UserIds ?? [],
        memberRoleDeletes: value?.fixtures?.discord?.memberRoleDeletes ?? [],
        memberRolePuts: value?.fixtures?.discord?.memberRolePuts ?? [],
        permissionOverwrites: value?.fixtures?.discord?.permissionOverwrites ?? [],
        roleCreates: value?.fixtures?.discord?.roleCreates ?? [],
        roles: value?.fixtures?.discord?.roles ?? [],
        sends: value?.fixtures?.discord?.sends ?? [],
        typing: value?.fixtures?.discord?.typing ?? [],
        uploadFailures: value?.fixtures?.discord?.uploadFailures ?? [],
        uploads: value?.fixtures?.discord?.uploads ?? [],
      },
      npm: {
        invocations: value?.fixtures?.npm?.invocations ?? [],
      },
      npx: {
        invocations: value?.fixtures?.npx?.invocations ?? [],
      },
      security: {
        credentials: value?.fixtures?.security?.credentials ?? {},
        invocations: value?.fixtures?.security?.invocations ?? [],
      },
      network: {
        blocked: value?.fixtures?.network?.blocked ?? [],
      },
      launchctl: {
        invocations: value?.fixtures?.launchctl?.invocations ?? [],
        loaded: value?.fixtures?.launchctl?.loaded ?? [],
        loadFailuresRemaining: value?.fixtures?.launchctl?.loadFailuresRemaining ?? 0,
        unloadFailuresRemaining: value?.fixtures?.launchctl?.unloadFailuresRemaining ?? 0,
      },
      processes: value?.fixtures?.processes ?? [],
      schtasks: {
        definitions: value?.fixtures?.schtasks?.definitions ?? {},
        failures: value?.fixtures?.schtasks?.failures ?? {},
        invocations: value?.fixtures?.schtasks?.invocations ?? [],
        running: value?.fixtures?.schtasks?.running ?? {},
        tasks: value?.fixtures?.schtasks?.tasks ?? [],
      },
      registry: value?.fixtures?.registry ?? null,
      tmux: {
        ...(value?.fixtures?.tmux ?? {}),
        sessions: value?.fixtures?.tmux?.sessions ?? {},
      },
      whisper: {
        failures: value?.fixtures?.whisper?.failures ?? {},
        invocations: value?.fixtures?.whisper?.invocations ?? [],
        transcriptions: value?.fixtures?.whisper?.transcriptions ?? {},
      },
    },
    snapshots: value?.snapshots ?? [],
  };
}

export function readState(explicitStateDir) {
  const file = stateFile(explicitStateDir);
  if (!fs.existsSync(file)) {
    return initialState();
  }
  return normalizeState(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function writeState(nextState, explicitStateDir) {
  const dir = stateDir(explicitStateDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = stateFile(dir);
  const normalized = normalizeState(nextState);
  const tmp = path.join(dir, `.state.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(normalized)}\n`);
  replaceStateFile(tmp, file);
  return normalized;
}

// Read-modify-write under the cross-process state lock. Harness helpers that
// run while fixture children (such as the fake Discord gateway poller) also
// write state must use this, or one writer silently drops the other's change.
export function updateState(explicitStateDir, updater) {
  return withStateLock(stateDir(explicitStateDir), () => {
    const current = readState(explicitStateDir);
    const next = updater(current) ?? current;
    return writeState(next, explicitStateDir);
  });
}

export function seedRegistry(workspaceOrRegistry, maybeRegistry) {
  const workspace = maybeRegistry === undefined ? null : workspaceOrRegistry;
  const registry = maybeRegistry === undefined ? workspaceOrRegistry : maybeRegistry;
  if (workspace?.repoDir) {
    fs.writeFileSync(path.join(workspace.repoDir, "registry.json"), `${JSON.stringify(registry, null, 2)}\n`);
  }
  return updateState(workspace?.stateDir, (state) => {
    state.fixtures.registry = registry;
    return state;
  });
}

export function seedFixtureProcess(processRow, options = {}) {
  return updateState(options.stateDir, (state) => {
    state.fixtures.processes.push({ ...processRow });
    return state;
  });
}

export function seedTmuxSession(name, session = {}, options = {}) {
  return updateState(options.stateDir, (state) => {
    state.fixtures.tmux.sessions[name] = { name, ...session };
    return state;
  });
}

// State directories of Test Workspaces the harness has removed, or is removing.
const retiredStateDirs = new Set();

// Called by a Test Workspace's teardown just before it removes its files.
export function retireStateDir(explicitStateDir) {
  retiredStateDirs.add(path.resolve(explicitStateDir));
}

// For records of what happened: commands, events, snapshots. One can arrive
// after its Test Workspace was torn down, since a child's `close` waits for
// every holder of its pipes. Nothing reads it then, and writing it would bring
// the removed state directory back, so it is dropped. While the workspace is
// live a failure to record still throws.
export function recordState(explicitStateDir, updater) {
  if (retiredStateDirs.has(path.resolve(stateDir(explicitStateDir)))) return null;
  return updateState(explicitStateDir, updater);
}

export function recordCommandInvocation(invocation, options = {}) {
  const { env: _env, stdout: _stdout, stderr, ...rest } = invocation;
  return recordState(options.stateDir, (state) => {
    state.commands.push({
      at: new Date().toISOString(),
      ...rest,
      stderr: typeof stderr === "string" ? (stderr.length > 4096 ? stderr.slice(-4096) : stderr) : "",
    });
    return state;
  });
}

function sha256(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function walkFiles(root, relative = "") {
  const absolute = path.join(root, relative);
  if (!fs.existsSync(absolute)) {
    return [];
  }
  const stat = fs.statSync(absolute);
  if (stat.isFile()) {
    return [relative];
  }
  if (!stat.isDirectory()) {
    return [];
  }
  return fs.readdirSync(absolute).flatMap((entry) => walkFiles(root, path.join(relative, entry)));
}

export function snapshotFiles(root, files, options = {}) {
  const selected = files ?? walkFiles(root);
  const snapshot = Object.fromEntries(
    selected
      .filter((file) => fs.existsSync(path.join(root, file)) && fs.statSync(path.join(root, file)).isFile())
      .map((file) => {
        const content = fs.readFileSync(path.join(root, file));
        return [file, { bytes: content.byteLength, sha256: sha256(content) }];
      }),
  );
  recordState(options.stateDir, (state) => {
    state.snapshots.push({
      at: new Date().toISOString(),
      root,
      files: snapshot,
    });
    return state;
  });
  return snapshot;
}

// Not through recordState: cleanup() records its failures after the workspace
// has gone, for the test to read.
export function recordDiagnostic(kind, value, options = {}) {
  return updateState(options.stateDir, (state) => {
    if (!Array.isArray(state.diagnostics[kind])) {
      state.diagnostics[kind] = [];
    }
    state.diagnostics[kind].push(value);
    return state;
  });
}
