# CCDM Local-Fake E2E Harness

## Windows Checkout

On Windows, turn on Developer Mode and run `git config --global core.symlinks true` **before** cloning. `CLAUDE.md` and `.mex/AGENTS.md` are committed as symlinks to `AGENTS.md`; without symlink support Git checks them out as small text files holding the link target, so the root agent loads no runbook. A clone made earlier keeps the text files: clone again after changing the setting. `tests/e2e/checkout-contract.test.js` fails, naming the file and this fix, when either file is neither a symlink to `AGENTS.md` nor a copy of it.

`.gitattributes` checks every text file out with LF, whatever `core.autocrlf` says, and `*.cmd` and `*.ps1` with CRLF.

## Running on Windows

The suite needs Git for Windows, Python 3 and the .NET Framework `csc.exe` that ships with Windows. `npm test` stops before starting any file, with one message, when one of them is missing.

Each fixture tool is `<tool>.exe` plus `<tool>.shim`, hard-linked into each workspace. The `.exe` is a launcher compiled from `tests/e2e/support/fixture-shim.cs` once per content hash and cached in a `ccdm-fixture-launcher-<hash>` temp directory. The `.shim` is UTF-8, one item per line: the program to start (or `:noop`, which exits 0 and is how `sleep` works), then any leading arguments. The launcher copies the caller's arguments from the raw command line, so the child parses exactly what the caller wrote.

`tests/e2e/support/platform.js` holds what differs by OS:

- `PYTHON`: `CCDM_PYTHON`, else `python3` on POSIX; on Windows the interpreter `py -3` runs, else `python`, never the Microsoft Store stub. Tests use this and never call `python3` directly. The `python3` fixture forwards to it, so `python3` inside a fixture or shell script still works.
- `interpreterFor(script)`: how to start a script. POSIX uses its shebang; Windows names the interpreter. `runScript()` goes through it.
- `platformGate(tag, reason)`: test options for an OS tag. `posix` runs on Linux and macOS and is skipped on Windows. `darwin` runs only on macOS and only for a test that needs a real macOS facility; a test that passes on Linux with fixtures is never `darwin`. `win32` runs only on Windows.

Write the gate on the `test(` line, directly or through a `const` holding it, so the budget check can read it. A suite gated as a whole goes in `tests/e2e/support/surfaces.js`, whose `runSurface()` records which suites run on which OS, and the file takes its `test` from `suiteTest(nodeTest, import.meta.url)`.

Every test skipped on Windows needs an entry in `tests/e2e/windows-skip-budget.json` with its file, test name, tag, `category` and reason, and `budget` must equal the number of skipped tests. The category comes from the closed list in CI Behavior; a `posix-pair` entry also names its `windows_test`, the Windows test that covers the same behaviour. `tests/e2e/windows-skip-budget.test.js` fails on an unlisted skip, a stale entry, a count that differs from `budget`, or a category that is missing or not on the list.

Seams: `CCDM_E2E_CSC` and `CCDM_E2E_GIT_SH` name the compiler and `sh.exe`; a path that does not exist counts as missing.

## Run Commands

Run the default suite with:

```sh
npm test
npm run test:e2e
```

Both run `tests/run-e2e.mjs`, which runs test files in parallel (`CCDM_E2E_JOBS`, default CPU count minus 1 on macOS and Linux; see Runner Settings and Reports below), longest first: by this machine's previous run (`ccdm-e2e-timings.json` in the temp dir), else by the committed `tests/e2e/timings.json`, with a file neither knows started first. A file that fails is queued for one rerun as soon as it ends, in duration order among the files still waiting, so reruns share the worker pool instead of running one by one at the end; if the rerun passes, the file is reported as `FLAKY` and the run still succeeds. Pass test files to run only those. `npm run test:serial` runs one file at a time:

```sh
node --test --test-concurrency=1 tests/e2e/**/*.test.js
```

Harness deadlines (`waitFor`, `waitForState`, the `runProcess` kill timer) are multiplied by `CCDM_E2E_TIMEOUT_SCALE` (default 4) so parallel load does not kill healthy runs; a passing test never waits them out. Fixture binaries are built once per content in a shared temp directory and linked into each workspace (symlinks on POSIX, hard links on Windows), and the repo's executable scripts are hard-linked rather than copied: macOS XProtect scans every newly written executable on first run, one at a time, which otherwise serializes parallel files.

### Runner Settings and Reports

`tests/run-e2e.mjs` reads these environment variables. On macOS and Linux the defaults keep the behaviour above; Windows gets a deadline, fewer jobs and no rerun by default (the `windows-e2e` CI job sets `CCDM_E2E_NO_RERUN=0`; see CI Behavior).

| Variable | Default | Effect |
|---|---|---|
| `CCDM_E2E_JOBS` | POSIX: CPU count minus 1, at least 2. Windows: CPU count minus 2, between 1 and 8 | Parallel test files. |
| `CCDM_E2E_FILE_TIMEOUT_MS` | POSIX: none. Windows: `600000` (10 min) | Per-file deadline; `0` turns it off. A file past it is killed and reported as `TIMED OUT`. Only the process the runner started for that file is killed, with its children: its process group on POSIX (SIGTERM, then SIGKILL after 5 s), its process tree on Windows (`taskkill /T /F`). Timed-out files are not rerun. |
| `CCDM_E2E_REPORT_DIR` | unset | Writes one TAP file per test file (`tests__e2e__<name>.test.js.tap`) and `summary.json`: per file its label, status, exit code, signal, tests, pass, fail, skipped, duration, timed out, crashed, rerun, flaky and workspace dirs, plus totals. Use an empty directory. |
| `CCDM_E2E_KEEP_FAILED` | unset | `1` keeps the TAP output and workspace dirs of every file that did not pass, and prints them as `# kept workspace:`. Without `CCDM_E2E_REPORT_DIR` the TAP files go to a new `ccdm-e2e-report-*` temp dir, printed as `# report:`. |
| `CCDM_E2E_NO_RERUN` | POSIX: unset (rerun on). Windows: `1` | `1` skips the rerun step; `0` turns it back on. |

Each file ends as passed, failed, crashed or timed out, and the summary counts each apart. A file is crashed when it was killed by a signal, printed no `# tests` line, or exited or threw outside a test: `node --test` reports that as a `not ok` named after the file with `exitCode:` or `signal:` in its YAML block, and exits 1 with `# fail 1`, so the exit code alone cannot tell.

`createWorkspace()` prints `ccdm-e2e-workspace <dir>` on stderr. The runner removes those dirs after each file, so a killed file, whose own teardown never ran, leaves nothing behind; under `CCDM_E2E_KEEP_FAILED=1` the workspace teardown leaves its dir for the runner to decide. The runner's own tests use the fixture files in `tests/fixtures/runner/`, which the default run does not pick up.

## Harness Architecture

The harness uses Node's built-in `node:test` runner. Each scenario creates an isolated Test Workspace with `createWorkspace()`, runs executable CCDM surfaces with `runScript()` or `runNodeEntrypoint()`, and coordinates fixture state through `$CCDM_TEST_STATE`.

Test Workspaces are assembled from Git-visible source files: tracked files plus untracked files that are not ignored. This lets new scripts and tests run before they are committed. The workspace builder refuses local-only artifacts and asserts that `registry.json`, `.env`, `CLAUDE.local.md`, `.claude`, and `.codex` are absent from the copied repo.

## Public Helper APIs

`createWorkspace()` returns frozen paths and an injected environment containing `cwd`, `HOME`, allowlisted `PATH`, `TMPDIR`, `NODE_OPTIONS`, `NODE_PATH`, and `$CCDM_TEST_STATE`.

`runScript()` spawns shell scripts from the Test Workspace in a detached process group with the injected environment and optional `args`. `runNodeEntrypoint()` does the same for Node entrypoints through `process.execPath`.

The teardown manager exposes `registerTeardownCallback(fn)` and `cleanup()`. Callbacks run idempotently in LIFO order on normal test cleanup and through process-level handlers for assertion failure, uncaught exception, unhandled rejection, `SIGINT`, `SIGTERM`, and process exit. Cleanup failures are recorded in fixture diagnostics.

On Windows every workspace owns a job object. `createWorkspace()` creates it, keeps its only handle in the test process, and writes its name to `.job` in the fixtures dir. Each fixture launcher (`fixture-shim.cs`) puts its child in that job and in a job of its own, before the child runs, so every descendant is a member. Killing a launcher ends its tree. When a launcher's child exits by itself the launcher exits too, and a detached grandchild (a fixture tmux session) stays running in the workspace job until teardown, as it would on POSIX.

Teardown sets the workspace's stop event. Each running launcher forwards `CTRL_BREAK_EVENT` to its child's process group, waits 2 seconds, then ends its tree; a launcher also does this on a real Ctrl+Break. The harness then waits for `.live` (one delete-on-close file per running launcher) to empty, terminates the job and closes it. If the test process dies, the kernel closes the job and the tree goes with it. A process is signalled this way only because a launcher of this workspace put it in the job, so no PID or command line is consulted. Recorded PIDs still running afterwards, which the job never held, keep the old path: stopped only when their command line holds the workspace marker.

## Fixture State

`$CCDM_TEST_STATE/state.json` uses schema version `1`:

```json
{
  "schemaVersion": 1,
  "commands": [],
  "diagnostics": {
    "cleanupFailures": [],
    "logs": [],
    "protectedPathViolations": []
  },
  "fixtures": {
    "codex": {
      "appServerInvocations": [],
      "bridgeInvocations": [],
      "protocolEvents": [],
      "servers": {},
      "stdioInvocations": []
    },
    "curl": {
      "requests": [],
      "routes": []
    },
    "discord": {
      "attachmentFetches": [],
      "attachments": {},
      "channelCacheGets": [],
      "channelFetches": [],
      "deliveredMessages": [],
      "edits": [],
      "failures": {},
      "fetches": [],
      "injectedMessages": [],
      "logins": [],
      "malformedRequests": [],
      "messageFetches": [],
      "messages": [],
      "nicknamePatches": [],
      "reactions": [],
      "ready": [],
      "restFailureUses": [],
      "restFailures": [],
      "restMessages": [],
      "sends": [],
      "typing": [],
      "uploadFailures": [],
      "uploads": []
    },
    "network": { "blocked": [] },
    "npm": { "invocations": [] },
    "npx": { "invocations": [] },
    "processes": [],
    "security": {
      "credentials": {},
      "invocations": []
    },
    "registry": null,
    "tmux": { "sessions": {} }
  },
  "snapshots": []
}
```

State helpers reload from disk on every read and write updates through atomic write-then-rename. Public helpers are `readState`, `writeState`, `seedRegistry`, `seedFixtureProcess`, `seedTmuxSession`, `recordCommandInvocation`, `snapshotFiles`, and `cleanup`.

## Fixture Contracts and Local Fakes

Scenario `PATH` contains only harness-owned fixture binaries and approved host wrappers. Missing required tools fail fast rather than falling through to the developer's original `PATH`.

The tmux/process fixture contract covers the Claude start surface:

- `tmux has-session` returns the current fixture session state with production-compatible exit codes.
- `tmux new-session -d -s <name> -- [env <NAME=value>...] zsh -ic <command>` validates the Claude Router launch shape (the `server:ccdm` channel with `CCDM_ROUTER_KEY_FILE`, never the official plugin or `DISCORD_STATE_DIR`), records the session command, wrapper environment, cwd, launch environment, and pane output, and runs a fake `claude` that hosts the real channel server.
- `tmux capture-pane` returns recorded pane output, and `tmux send-keys` is recorded so tests can assert the current start surface does not send trust-dialog keys.
- `ps axeww -o pid=,command=` and `pgrep -P <pid>` expose only rows owned by the current `$CCDM_TEST_STATE`; fabricated or foreign PID rows in fixture state are omitted.
- `pkill -TERM -P <pid>` sends SIGTERM only to harness-owned child rows exposed by the same process model.
- `sleep` is a fixture-mode no-op linked to the host `true` binary so background restart paths such as `sleep 8 && tmux send-keys` complete without waiting.
- The Claude fixture supports `claude --version`, validates `server:ccdm` listener invocations, records the invocation, and writes fixture session metadata under fixture `HOME/.claude/sessions` (or the launch's `CLAUDE_CONFIG_DIR`).

The same tmux/process contract covers the Codex startup surface:

- `tmux new-session -d -s <name> -- [env <NAME=value>...] zsh -ic <command>` validates the Router bridge launch shape and records `CODEX_HOME`, `CCDM_CODEX_PROJECT`, `CCDM_ROUTER_STATE_DIR`, `CCDM_ROUTER_KEY_FILE`, `CCDM_CHANNEL_READY_FILE`, `CHANNEL_ID`, `PROJECT_DIR`, `WS_PORT`, and `ALLOWED_USER_IDS`; no Discord token, bot app id, or bot display name reaches the launch.
- Codex startup tests seed registries with `type: "codex"`, `ws_port`, named `codex_accounts`/ `default_codex_account` fields or optional legacy `codex_home`, channel IDs, and Discord user/guild values. The only (placeholder) bot token is root's, in fixture root Discord state, and only the Router reads it; each launch writes the project's 0600 Router launch key.
- `scripts/resolve-codex-home.py` validates named and legacy selectors and supports the root restart's `ROOT_CODEX_HOME` → top-level named/raw selector → ambient `CODEX_HOME` → `~/.codex` precedence through the same executable surface. It expands `~`, normalizes path components without resolving symlinks, and requires a usable home plus any present `config.toml` before project startup mutates MCP config, or before either launch path mutates tmux or registry state.
- Named-account startup scenarios seed `codex_accounts`, `default_codex_account`, and project `codex_account` selectors, then assert project overrides, Default Codex Account inheritance, root selection, `ROOT_CODEX_HOME` precedence, and registry re-read through the recorded `CODEX_HOME`.
- Named-account failures cover malformed alias maps, null/empty/wrong-typed selectors, same-scope named/raw conflicts, unknown aliases, aliased-home usability, and broken unrelated-project selectors while preserving the existing failure-ordering assertions.
- Fresh setup and registry example scenarios assert generic named-account fields, the absence of the legacy `codex_home` key from fresh output, and placeholder-only values; the operator documentation audit checks the account model, precedence, login, persistence, migration, restart, and rollback guidance. They also assert the one-bot registry shape: fresh `setup.sh` output has `root_channels` and `root_allowed_user_ids` with no pool fields and writes no plugin `access.json`, its printed next steps name `scripts/install-router-service.sh`, `router status`, and `restart-root-agent.sh`, and `registry.example.json` shows a per-project `webhook_id` with no bot tokens.
- Codex resolver scenarios cover null versus malformed selectors, actionable failures for missing/non-directory/inaccessible homes and unusable `config.toml`, broken versus valid symlinks, paths with spaces, unresolved paths, and ignored broken selectors on unrelated projects. Successful scenarios assert the resolved `CODEX_HOME` in the recorded tmux launch; failure scenarios assert no tmux session, MCP cleanup, or PID mutation.
- Root restart scenarios additionally assert ambient fallback, emergency `ROOT_CODEX_HOME` recovery over a broken registry home, current-registry re-read on repeated restarts, and preservation of the existing `root_agent` tmux session and listener process when root validation fails.
- The fixture runs the recorded bridge command against the fake app-server and a real Router so the launch can wait for the bridge's Router hello. App-server protocol behavior belongs to the Codex bridge scenarios.
- The `npm` fixture fails closed and records invocations so startup scenarios can prove Test Workspaces do not run package installation or contact npm.

## Approved Dependency Resolution

Dependencies are installed only in the source checkout before the suite runs. Test Workspaces do not run `npm ci`, do not contact the npm registry, and do not use the developer's original `PATH`.

Child processes resolve approved real dependencies such as `ws` through the injected `NODE_PATH`. Workspace-local module overlays provide fake `discord.js` and `form-data` packages for the executable surfaces under test. This keeps real package resolution explicit while preserving Local Fakes for Discord gateway, REST, CDN, upload, Codex app-server, tmux, process, Keychain, curl, npm, and npx boundaries.

## Child-Scoped JavaScript Interception

The Codex bridge/basic-turn scenarios add child-scoped JavaScript interception. This extends ADR-0002's fixture-binary strategy for Node-only boundaries that cannot be reached through `PATH`:

- `createBridgeWorkspace()` installs a temp-workspace `discord.js` overlay and `bridgeChildEnv()` injects `NODE_OPTIONS=--require <workspace>/tests/e2e/support/preload.cjs` only into child processes under test. The harness process keeps `NODE_OPTIONS` empty.
- The preload replaces `globalThis.fetch`, fails closed for unexpected `http`, `https`, and `net` egress, allows only the local WebSocket upgrade for the scenario `WS_PORT` and Unix-socket connections inside the Test Workspace (such as the Router socket), and routes Discord member nickname PATCHes plus Discord CDN attachment fetches into fixture state.
- The `discord.js` shim exports `Client`, `GatewayIntentBits`, and `Partials`, records login/ready/channel fetch/typing/send behavior, and consumes test-injected gateway messages from `$CCDM_TEST_STATE`.
- `startFakeCodexServer()` owns the fake Codex WebSocket protocol. It covers `initialize`/`initialized`, MCP status/delete/write/reload, `thread/start`, system and user `turn/start`, active-turn `turn/steer`, `thread/compact/start`, `thread/archive`, approval requests, agent deltas, MCP reply detection, context-compaction completion, token-usage notifications, WebSocket close, and startup no-thread-id failure.
- The `codex` fixture validates `app-server --listen ws://127.0.0.1:<port>`, requires a harness-owned fake server for that port, records the invocation, and stays alive until the bridge exits.
- The `codex` fixture also implements the poster's `app-server --stdio` JSON-RPC boundary, records one invocation per selected `CODEX_HOME`, and returns scenario-authored live rate-limit or failure responses.
- Bridge control-flow scenarios cover successful steer, stale-turn queue fallback, queued reaction cleanup, `/compact`, `/clear`, `/restart`, compact/clear during an active turn, non-retryable Codex errors, guarded one-shot recovery from a generic terminal `response.failed`, MCP cleanup/registration failures, and command diagnostics.
- Attachment scenarios cover empty messages, inline image data, fetched text attachments, binary downloads into `.discord-attachments`, attachment fetch failures, and Discord send failures. The Discord shim can reject `channel.send()` through fixture state so tests can assert the bridge's current failure diagnostics.

The Discord MCP JSON-RPC scenarios drive `scripts/discord-mcp-server.js` directly through stdin/stdout with the same child-scoped preload. Every Codex MCP server is a Router client: the scenarios start a real Router serving a router-transport Codex project (its webhook and launch key in place) and give the server `CCDM_ROUTER_KEY_FILE`, `CCDM_CODEX_PROJECT`, and `CHANNEL_ID`, or `CCDM_ROUTER_ROLE=root` with root's key. The server holds no Discord token; stdin stays open until each call's response arrives, since a Router-backed server exits when Codex closes stdin:

- The fake Discord REST store also covers channel webhooks for the Router: `POST/GET /channels/:channel/webhooks` with the bot token, and `POST /webhooks/:id/:token` execute with `wait=true`, username and avatar overrides, and rejection (recorded in `webhookRejections`) of names or usernames containing `discord` or `clyde` or longer than 80 characters. Executed messages are stored in `messages` with their `webhookId` and `username`. Multipart executes (`payload_json` plus `files[n]`) record `uploads`, and content over 2000 characters is rejected. `PATCH /webhooks/:id/:token/messages/:message` edits only that webhook's messages (recorded in `webhookEdits`, username unchanged), `GET /channels/:channel/messages/:message` answers 404 for a sent or injected message that lives in another channel, and `POST /channels/:channel/typing` and reaction `DELETE .../@me` are recorded in `typing` and `reactionDeletes`. Single-message GETs also find seeded `history` messages in their channel, return injected messages' attachments (with `refreshedUrl` standing in for Discord re-signing a stale URL), and are all recorded in `messageFetches`. Scripted `rateLimits` rules (`{ method, path, authorization, count, retryAfter, bucket, global }`, `count: null` for a route that never recovers) answer matching requests with Discord's 429 shape (`Retry-After`, `X-RateLimit-Bucket`, `X-RateLimit-Remaining: 0`, `X-RateLimit-Reset-After`, and `X-RateLimit-Global` for global limits) and record each 429 in `rateLimitHits`; unlike `restFailures`, any rule may match, so other routes keep working.
- For guest access the fake Discord REST store answers `GET /channels/:channel` for a channel seeded in `channels`, with its current `permission_overwrites` (the seeded ones, then every overwrite written or deleted since), and `DELETE /channels/:channel/permissions/:id` (recorded in `permissionOverwriteDeletes`; 404 for an overwrite the channel does not have). A test that seeds `requestLog: []` gets every Discord REST request, in order, as `{ method, path, authorization, body }`.
- The fake Discord REST store covers `POST/PATCH/GET /channels/:channel/messages`, `PUT /reactions/:emoji/@me`, single-message attachment lookup, scripted 400/401/403/404/429/5xx API failures, and CDN attachment downloads.
- `tests/e2e/support/form-data-shim.cjs` is installed by the preload as the workspace-local `form-data` package so dynamic `import("form-data")` resolves without the real dependency. Its `FormData.prototype.submit()` implementation routes Discord uploads into fixture state and blocks non-Discord submit targets as `form-data` egress. The Router's own uploads are multipart webhook executes through the fake `fetch`, recorded as `uploads` on the webhook message.
- MCP tests cover `initialize`, `notifications/initialized`, `tools/list`, unknown methods, malformed JSON input, missing env (no Router key file, or a key file without a project), the bridge scope token, root multi-channel mode as the Router root role with a signed channel scope (and its refusal for a project-role server or outside root's Router scope), Claude's read-only mode (only the recent-message reader and range export, using the state-directory token), and each public tool as a Router operation: `reply`, `edit_message`, `react`, `fetch_messages`, `read_last_x_messages_in_channel`, `export_message_range`, and `download_attachment`. Router failures surface as MCP error content `Router <op> failed: <code>` (`invalid_args`, `not_found`, `scope_violation`, `discord_error`, `rate_limited`), with the Discord status in the Router's `op_failed` log line.
- Reply coverage includes empty text, missing files, reply references as webhook jump links, upload success/failure, the Router enforcing the advertised 10-file limit, and the current behavior that the advertised 25MB limit is not locally enforced before upload.
- Fetch/download coverage includes limit capping, the Router's rate-limit retry, a private transcript for 500-message pagination, bad negative limits, attachment default index, out-of-range and negative indexes, missing attachments, absolute save directories, filesystem writes, CDN failures, and blocked network egress.

The Claude usage-report scenarios drive `scripts/claude-usage.sh` with fixture home data and local-fake external boundaries:

- Fixture home data covers `~/.claude/stats-cache.json`, `history.jsonl`, and session JSON files. Scenarios assert lifetime totals, last-seven-days date logic, current/longest streaks, project history parsing, session listing, and corrupt session JSON tolerance.
- The `security` fixture supports `find-generic-password -s "Claude Code-credentials" -w`, records invocations, and returns test-seeded OAuth keychain JSON. Missing credentials make the script exercise its current graceful no-auth path.
- The `curl` fixture records method, URL, path, query, headers, and body under `$CCDM_TEST_STATE`, matches extensible route entries by method/hostname/path/url, supports JSON and raw-body response modes, and blocks unapproved targets as network egress.
- OAuth profile and usage routes are faked through `https://api.anthropic.com/api/oauth/{profile,usage}`. Malformed API responses are covered as current graceful warning behavior.
- The `launchctl` fixture records LaunchAgent `unload`, `load`, and `list` calls under `$CCDM_TEST_STATE`; installer scenarios never touch the real user's LaunchAgents directory.
- The script is the macOS and Linux report. On Windows the scenarios that need it to read the fixture home's history or more than one Keychain item are skipped (`posix`); `ccdm-usage.test.js` runs the same scenarios on `scripts/ccdm usage`, the Windows report.

The tracked `scripts/usage-stats-poster.py` scenarios drive the manual Discord posting surface with the same Test Workspace and Keychain fixture plus a local HTTP fake for Anthropic and Discord:

- The poster reads an ignored root `.usage-stats-poster.json`, derives `registry.json` from the repository location, and posts Claude and configured Codex sections with the root bot token from fixture root Discord state (`ROOT_DISCORD_STATE_DIR`).
- Claude OAuth discovery reports the default login plus valid extra `~/.claude-*` config directories, using each directory's `.claude.json` organization/email label and derived Keychain service; malformed or non-directory candidates are ignored.
- Named Codex Account discovery uses `codex_accounts` with the Default Codex Account first, alphabetical remaining aliases, one query per unique Codex Home, and deterministic shared-home labels. Registries without named accounts fall back to top-level and project Legacy Codex Home overrides; malformed named-account fields fail visibly.
- Valid mixed registries retain named-account ordering, add non-conflicting top-level/project Legacy Codex Homes, and deduplicate shared paths; same-scope named/raw selector conflicts fail visibly.
- Missing or unreadable configured homes remain visible as unavailable. The poster tries live `codex app-server --stdio` rate limits first, renders available full-reset credits, then falls back to recent session JSONL token counts while ignoring corrupt or partial records and marking stale rate-limit/token-count data. It uses registry values only and never discovers `ROOT_CODEX_HOME` from its environment.
- The tracked `.usage-stats-poster.example.json` contains placeholders only. Tests cover config validation, import/help no-I/O behavior, configured Claude API-account transcript cost estimates, Discord field truncation, missing credentials, malformed config, unreachable endpoints, and credential redaction.
- Poster scenarios cover named-account ordering, shared-home deduplication and labeling, legacy fallback, malformed named-account validation, unavailable homes, full-reset metadata, live-rate-limit failure and stale JSONL fallback, corrupt session records, account-specific Claude 401 guidance, and environment isolation.
- Antigravity scenarios point `CCDM_AGY_BIN` at a fake `agy` shell script that prints the sanitized `tests/fixtures/agy-usage.json` (or a scripted failure) and records its cwd and arguments. They cover the `Antigravity` field beside Claude, the read-only `-p /usage --output-format json` invocation from the repository root, `antigravity` history cards, `--dry-run` (no token, post, or history), the omitted field on a machine without agy, the unavailable line for a missing binary, sign-in errors, print timeouts, wall-clock timeouts that kill agy's process group, crashes, unreadable or empty output, bad fractions, and `Antigravity (cont.)` fields within Discord's limits. No scenario runs the real agy.
- `anthropic_base_url` and `discord_base_url` are optional config overrides used only to point default E2E scenarios at the local HTTP fake; production defaults remain the real service URLs.
- `tests/e2e/usage-stats-installer.test.js` drives the opt-in LaunchAgent installer through the `launchctl` fixture and asserts the Python 3 prerequisite and a Pillow-free install, absolute-path plist rendering, secret/config exclusion, the 600-second default (with interval-only overrides), invalid-render refusal, unload-before-load replacement, idempotency, launch-state/log reporting, no automatic Discord post, and unchanged `setup.sh` behavior. Poster scenarios also cover private SQLite history snapshots, UTC 10-minute collection versus UTC 30-minute text Usage Report posts, duplicate ledgers, retention, schema/path safety, malformed utilization, image-read failures, and size-warning suppression.

The nickname/statusline scenarios drive `scripts/cc-discord-nicknames.sh`, `scripts/cc-statusline-wrapper.sh`, and their shared `_update-nickname.sh` helper:

- No session PATCHes a nickname: project and root state directories that still hold bot tokens, a stale registry pool entry, and repeated renders all leave the shell-level fake `curl` and the fake Discord nickname store empty, and write no `/tmp/cc-context-<state>` file.
- Pass-through scenarios cover `DISABLE_DISCORD_MESSAGE=true`, missing `DISCORD_STATE_DIR`, and missing `context_window.used_percentage`.
- Router sessions (`CCDM_ROUTER_KEY_FILE`) write the latest context percentage to their launch directory instead (`router-claude-session.test.js`).
- `cc-statusline-wrapper.sh` pipes stdin JSON to the `npx` fixture as `npx -y ccstatusline@latest`; the fixture returns deterministic output and blocks unapproved package execution without npm network access.
- Shell-level fake `curl` routing is separate from JS-level Discord interception: these shell scripts use the fixture binary on `PATH`, while bridge and MCP tests route Discord REST and gateway behavior through the child-scoped preload and JavaScript shims.

The stop/restart surfaces add these process-safety assumptions:

- `scripts/stop-session.sh` is driven as a black-box script. Tests do not intercept shell builtin `kill`; safety comes from fake `ps` and `pgrep` exposing only real harness-owned placeholder PIDs.
- Stop scenarios cover Claude and Codex happy paths, recorded-PID ownership skips, already-stopped projects, orphan listener sweeps, SIGTERM-resistant child fallback to SIGKILL, missing Codex sweep fields, and registry cleanup.
- `restart-root-agent.sh` is exercised against fixture `root_agent` tmux state, including pane PID lookup, `pkill`, retry after a failed `kill-session`, fresh launch as a Router root client against a real Router, development-channel confirmation `send-keys`, launch failure diagnostics, and teardown failure diagnostics. `router-root-claude.test.js` drives the same launcher with the fake `claude` hosting the real channel server in the root role: `router status` shows root, root-channel messages and project-channel bot mentions reach root only, root's `reply` posts as the bot, no Discord token reaches the session, and a failed hello removes root's key.
- Root's emergency fallback (`router-root-fallback.test.js`) kills the real Router under root Claude and root Codex with a shortened `CCDM_ROOT_FALLBACK_AFTER_MS`: root logs in directly and posts its notice in the primary root channel, only root-channel messages from allowed users reach it (project-channel mentions don't), and after the Router restarts the fake's recorded `destroys` shows the direct client gone before root's `connected_at`, with each message delivered once. The real 2-minute default is asserted there once.
- `restart-root-codex-agent.sh` runs the real Codex bridge in root mode against the fake app-server and a real Router (`router-root-codex.test.js`): `router status` shows root, root-channel messages and project-channel bot mentions reach root Codex only, same-author messages steer while other channels and authors queue, root's `reply` into a project channel posts as the bot, no Discord token reaches the session env, launch files, or bridge MCP config, and a failed hello removes root's key.
- Signal ordering is asserted by observable outcomes: owned processes are gone after stop/restart. Exact shell builtin `kill -TERM` versus `kill -KILL` call ordering is intentionally not intercepted in the black-box harness.
- General command teardown also sweeps detached process groups created by `runScript()` and waits up to 5 seconds after SIGTERM before SIGKILL, which covers background shell/curl/sleep/npx work left by statusline and restart-style scripts.

The Conversation Reminder scenarios drive `scripts/conversation-reminder-service.py`, its provider adapters, and `scripts/install-conversation-reminder-service.sh` as Executable Surfaces:

- The foreground worker runs against the stateful Discord fake in `preload.cjs`. That fake provides per-channel `history` with pagination, reaction membership, nonce-checked sends, deletions, and scripted failures. `CCDM_REMINDER_CLOCK_FILE` is a controllable clock, so expected times come from literal timelines instead of hour-long sleeps.
- The fake Gateway hands each injected message to only one client. Scenarios that need both a coding adapter and the root observer run the adapter while the worker is stopped. The durable event ledger carries its events into the worker's restart reconciliation.
- The worker suites are split by topic so that each file fits the per-file time limit on Windows, with their shared setup in `support/reminder-service.js`, `support/reminder-discovery.js` and `support/reminder-restart.js`. `conversation-reminder-service.test.js` covers sending, replacement and cleanup; `conversation-reminder-recovery.test.js` lost responses, crashes and operator recovery; `conversation-reminder-state.test.js` acknowledgment, closure and refused stores; `conversation-reminder-store.test.js` the event ledger, streaks, store migrations, the observer process and the Windows file permissions. `conversation-reminder-discovery.test.js` covers scanning and `conversation-reminder-discovery-eligibility.test.js` what history arms. `conversation-reminder-restart.test.js` covers catch-up after downtime, `conversation-reminder-restart-queue.test.js` the catch-up queue, reconnects and re-enable, and `conversation-reminder-restart-enable.test.js` restart state and enablement.
- `conversation-reminder-launchagent.test.js` installs through the `launchctl` fixture, then launches the rendered plist's `ProgramArguments` with its rendered environment. It keeps the harness fixture `PATH` so the worker cannot fall through to host tools. It proves the single-worker lock across supervised and foreground launches, disable and re-enable, private state, and the both-provider reply, reminder, and reply-or-close workflow with stopped coding agents. No scenario loads a real LaunchAgent or contacts Discord.

`thread-supervisor-launchagent.test.js` installs `scripts/install-thread-supervisor.sh` through the `launchctl` fixture and launches the rendered `ProgramArguments` against the harness Router. It covers `enable`, `disable`, `status`, `preflight`, the foreground `run` after `disable`, and `router status` thread permission lines, with root's permissions denied by literal name through the fake's `permissionDenials`.

## One-Bot Router Surfaces

The one-bot model's executables are covered against the real Router and the Contract-Checking Fake Discord (webhooks, `webhook_id` provenance, scripted 429s):

- **Router**: `scripts/router.js serve`, the client library, `router status`, `preflight`, and the `ensure-webhook`, `delete-webhook`, `probe`, and `migrate-root-config` admin commands, driven through the discord.js shim and raw socket frames for adversarial cases (out-of-scope targets, stale keys, wrong versions, malformed frames, observer writes).
- **Router installer**: `scripts/install-router-service.sh` against the `launchctl` Fixture Binary (preflight refusal, secret-free plist, rollback, one lock).
- **Claude channel server**: `scripts/ccdm-channel-server.js` for projects and root under the fake `claude` Fixture Binary.
- **Codex Router mode**: `scripts/codex-bridge.js` for projects and root against the fake app-server.
- **Root fallback**: root's emergency gateway after a killed Router, under a shortened `CCDM_ROOT_FALLBACK_AFTER_MS`.
- **Cutover**: `scripts/migrate-to-router.sh` migrate, verify, automatic rollback, and `--rollback` refusal.
- **Retirement**: `scripts/retire-pool.sh` dry run, refusal while a project is off the Router, and `--apply` side effects in the fake.

The documentation audit (`documentation-audit.test.js`) keeps the README, `CLAUDE.md.example`, `AGENTS.md`, `registry.example.json`, `setup.sh`, and `.mex` on the one-bot model and free of pool bot management instructions.

## Thread Conversations

Thread Conversation scenarios run on the Router harness. They use:

- the real `scripts/router.js` with the discord.js shim (thread channels with `type` and `parentId`, message types 0/18/19/21, `injectedThreads` for `threadCreate`/`threadUpdate`/`threadDelete`, and `shardResume`);
- the preload REST fake (webhook execute and edit honouring `thread_id`, thread create/PATCH/list/history, message edits that read back and 404 once deleted, and audit logs with `auditLogEntries`, `auditLogForbidden` and fetch counters);
- the real Thread Supervisor (`scripts/thread-supervisor.py run` plus its Node link, started by `startThreadSupervisor()` in `support/thread-supervisor.js`), the real `scripts/start-thread-session.sh`, the CCDM channel server and `codex-bridge.js`;
- the fixture `claude`, `codex` and `tmux` binaries, and the fake agy (`support/fake-agy.cjs`, named by `CCDM_AGY_BIN`), which speaks ACP over stdio and runs each session's real Discord MCP server.

Tests drive only Discord inputs and executable surfaces, and assert recorded Discord side effects, Router frames, CLI output and fixture-recorded turns. No test imports supervisor or Router internals. Expected values are literals from the decisions: usernames such as `demo-claude · 42%`, notice texts, caps 6 and 8, and the 10080-minute archive duration.

- `router-threads.test.js` and `router-thread-scope.test.js`: classification, the `thread_session_live` exactly-once ordering, the type-18 drop, and thread `scope_violation`s.
- `thread-supervisor.test.js`, `thread-claude-session.test.js` and `thread-codex-session.test.js`: binding, the boot handoff with 👀, replies with `thread_id`, start failures, and no token in any launch file.
- `thread-gemini-session.test.js`: a Gemini thread under a Claude project boots `gemini-bridge.js` against `support/fake-agy.cjs`, takes the bootstrap as its first turn, resumes its agy session after a stop, and refuses Gemini account aliases and Claude-only efforts.
- `thread-commands.test.js`, `thread-lifecycle.test.js`, `thread-capacity.test.js`, `thread-reconcile.test.js` and `thread-project-changes.test.js`: commands, archive and resume, caps, reconcile and registry changes.
- `thread-operations.test.js` and `thread-supervisor-launchagent.test.js`: the operator's thread command (`scripts/threads.sh` on macOS and Linux, `scripts/ccdm threads` on Windows), the resolver, thread ids in operator tools, `router status`, and the installer.
- `conversation-reminder-threads.test.js` and `conversation-reminder-thread-lifecycle.test.js`: the v8 reminder store and per-thread reminders; then nested `status`, reset, closure, delete, readiness and enable discovery. Their shared setup is `support/reminder-threads.js`.
- `thread-turn-reactions.test.js`: root's ⏳, ✅ and ⚠️ turn marks on thread inputs, with the status tick and settle window shortened through `CCDM_THREAD_STATUS_TICK_S` and `CCDM_THREAD_STATUS_SETTLE_S`. Other thread tests run with `CCDM_THREAD_TURN_MARKS=0` (the `supervisorEnv()` default), so no mark changes their reaction counts.
- `thread-conversation-journey.test.js` is the one cross-component test. With the Router, the Thread Supervisor, a Claude thread session and the Conversation Reminder worker all running, the owner creates a thread and gets a reply, the reminder fires in the thread after the turn, the owner's reply acknowledges it, `/close` archives the thread, closes its reminders and stops the session, and the next owner message reopens it with the same Claude conversation.

The live thread → Claude reply, thread → Codex reply and `/close` checks belong to the Live Smoke Suite's post-merge operator checklist in `docs/thread-supervisor.md`. They are not part of the Default CI Suite.

## Agent Messages

Agent Message scenarios drive the real Router (`scripts/router.js`), `scripts/ccdm agent-messages`, `scripts/ccdm-channel-server.js`, `scripts/codex-bridge.js`, `scripts/gemini-bridge.js`, `scripts/discord-mcp-server.js`, the Thread Supervisor, and the Conversation Reminder service against the Contract-Checking Fake Discord and local provider fakes, observing only behaviour (no test reads `agent-messages.jsonl` internals or Router in-memory state; timing is shortened only with `CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS`, `CCDM_ROUTER_AGENT_MESSAGE_RATE_WINDOW_MS`, `CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS` for the pre-expiry Peer Channel read guard interval, default 5000 ms scaled with `CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS`, and `CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS` for the post-start liveness settle delay on Peer Channel catch-up requests, default 45000 ms, never past the request's expiry):

- **Router core, threads, expiry, limits, reliability, restart, and status:** `router-agent-messages.test.js`, `router-agent-messages-threads.test.js`, `router-agent-messages-expiry.test.js`, `router-agent-messages-limits.test.js`, `router-agent-messages-reliability.test.js`, `router-agent-messages-restart.test.js`, and `router-agent-messages-status.test.js`.
- **CLI:** `ccdm-agent-messages.test.js` (`allow`, `revoke`, `list`, guest warning, registry lock, hot reload) and `ccdm-agent-messages-log.test.js` (`log` with Router stopped and after compaction).
- **Providers (request, reply, refusal, offline target, expiry, reconnect, duplicate delivery, own-turn isolation, and thread sender/target):** `claude-agent-messages.test.js`, `claude-agent-messages-gate.test.js`, `codex-agent-messages.test.js`, and `gemini-agent-messages.test.js`.
- **Reminders and thread lifecycle:** `conversation-reminder-router-claude.test.js`, `conversation-reminder-thread-lifecycle.test.js`, `conversation-reminder-codex-agent-messages.test.js`, `conversation-reminder-gemini-agent-messages.test.js`, `conversation-reminder-discovery.test.js`, `thread-turn-reactions.test.js`, and `thread-capacity.test.js`.

### Two Routers on One Fake Discord

Cross-machine scenarios run two real `scripts/router.js serve` processes against one shared Contract-Checking Fake Discord, each with its own Test Workspace, registry, bot token, home directory, and Router state directory:

- Start the first workspace with `createRouterWorkspace(registryA, { token?, botUser? })`, then create the second workspace on the first one's fake with `createPeerWorkspace(workspaceA, registryB, { token?, botUser? })` from `tests/e2e/support/router.js`. `createPeerWorkspace` points the second workspace's `CCDM_TEST_DISCORD_STATE` at the first workspace's state directory while keeping `CCDM_TEST_STATE`, `HOME`, `repoDir`, `registry.json`, and `routerStateDir` isolated per machine.
- Start and stop each Router independently with `startRouter(workspaceA)` / `routerA.stop()` and `startRouter(workspaceB)` / `routerB.stop()`. Stopping or restarting one Router leaves the other connected, and the restarted Router logs back in as the same bot user.
- Each bot token maps to a persistent bot identity in `fixtures.discord.botUsers` (defaulting to `fixture-bot-user-id` for the first token and `fixture-bot-user-id-2` for the second, or set explicitly with `registerBotUser(workspace, token, { id, username, tag? })`). `GET /api/v10/users/@me`, channel posts, and reactions resolve the bot user from the `Authorization: Bot <token>` header and reject malformed or unauthenticated requests into `malformedRequests`.
- Each gateway client keeps its own delivery cursor and records every delivery in `deliveredMessages`, `deliveredReactions`, and `deliveredThreads` with its `clientUserId`. A channel message posted by a bot (not through a webhook) or a reaction a bot adds crosses once to every other connected gateway client with that bot as author/user, and is never echoed back to the poster.
- `injectDiscordMessage(workspace, ...)` and `injectDiscordReaction(workspace, ...)` write to the shared fake Discord and deliver once to every connected client as any author: the owner, a third bot (`author: { id, username, bot: true }`), a webhook (`webhookId`), or a registered bot (`asBot: token`).
- Tests control fake Discord's clock independently of the machines' clock through `fixtures.discord.clockOffsetMs` (offset added to `Date.now()`) or `fixtures.discord.clockNowMs` (fixed instant), which stamps Discord API `Date` headers and created messages; `GET /api/v10/channels/:id/messages` (with `after` pagination), `GET /api/v10/channels/:id/messages/:msgId` (with reaction summaries), and `GET /api/v10/channels/:id/messages/:msgId/reactions/:emoji` work over bot-posted messages and seeded `history`/`reactionUsers`.
- The discord.js shim exposes each channel's `@everyone` role (`guild.roles.everyone`), treats channels as private to `@everyone` by default, and lets tests expose `@everyone` `ViewChannel` visibility per channel via `fixtures.discord.everyoneCanViewChannels` (alongside `missingChannels`, `permissionDenials`, `channelPermissionDenials`, and `readyDelayMs`).
- `tests/e2e/peer-harness-contract.test.js` covers the two-Router harness contract across Linux, macOS, and Windows.

## Diagnostics

Command results include command metadata, cwd, redacted environment, stdout, stderr, exit code, signal, fixture state, and file snapshots. Diagnostics redact env values, headers, registry values, `.env` files, command lines, request bodies, OAuth tokens, Discord bot tokens, token-shaped strings, and `Authorization` headers before attaching failure context.

## Test Workspace Isolation

Runtime guards fail on attempted access to the developer checkout registry, real `~/.claude`, real `~/.codex`, real tmux, real Keychain (`security`), and unapproved global temp files. Bridge scenarios also fail closed on unexpected Discord, CDN, `fetch`, `http`, `https`, and `net` egress. Usage-report scenarios additionally fail closed on unapproved `curl` targets, including missed OAuth routes.

## Live Gate

Live smoke tests are skipped unless all of the following are true:

- `CCDM_LIVE_E2E=1`
- `CCDM_LIVE_DISCORD_BOT_TOKEN` is set
- `CCDM_LIVE_DISCORD_CHANNEL_ID` is set
- `CCDM_LIVE_DISCORD_USER_ID` is set

The default CI suite never requires live credentials.

All documented live secrets must be non-empty before a live smoke test may run. Issue #4 does not require a live-smoke scenario matrix; live coverage remains a narrow opt-in drift check for real boundaries.

## Live Smoke

`tests/e2e/live-smoke.test.js` mirrors the 2026-09-29 Router feasibility test against real Discord, Claude, and Codex. It detects drift in Discord webhooks and gateway routing, in Claude's development-channel flag and its confirmation prompt, and in the Codex bridge. It does not repeat the local-fake scenarios. The operator runs it by hand from a checkout with `tmux`, `claude`, and `codex` on `PATH` and logged in:

```sh
CCDM_LIVE_DISCORD_BOT_TOKEN=<root bot token> \
CCDM_LIVE_DISCORD_CHANNEL_ID=<any channel in the CCDM server> \
CCDM_LIVE_DISCORD_USER_ID=<owner user id> \
CCDM_LIVE_E2E=1 node --test tests/e2e/live-smoke.test.js
```

- `CCDM_LIVE_DISCORD_CHANNEL_ID` names the guild, and the throwaway channels are created in its category. The root bot needs Manage Channels and Manage Webhooks there.
- The Router drops bot-authored messages, so the owner sends the inbound messages. The test pings the owner in each throwaway channel and waits up to `CCDM_LIVE_OWNER_WAIT_MS` (default 10 minutes) for each one. It waits up to `CCDM_LIVE_REPLY_WAIT_MS` (default 5 minutes) for each agent reply, and `CCDM_LIVE_QUIET_MS` (default 30 seconds) for silence after the mention.
- Optional: `CCDM_LIVE_CODEX_HOME` selects the Codex home, and `CCDM_LIVE_CLAUDE_HOME` becomes the Claude project's `claude_home`. Otherwise the operator's defaults are used.

The test runs the following steps:

1. It copies the Git-visible source into a private `ccdm-live-*` temp directory. The registry, Router state, root `.env`, reminder state, and a private tmux server (`TMUX_TMPDIR`) all live there, so the checkout's `registry.json` and the operator's running sessions are never touched.
2. It starts a real Router (`scripts/router.js serve`) and creates two throwaway text channels (`ccdm-live-claude-*`, `ccdm-live-codex-*`). It gives the `live-claude` and `live-codex` router-transport projects their webhooks through `ensure-webhook`, and connects a root client with a root key.
3. It launches `start-session.sh live-claude` against the real `claude` binary and requires `Channel server connected to the Router`, which prints only after the development-channel confirmation was auto-accepted and the channel server's hello succeeded. It then launches `start-codex-session.sh live-codex` and requires `Bridge connected to the Router`. `router status --json` must list both project sessions with their scopes, and no file under the Router state, reminder state, or workspace may contain the bot token.
4. For each project, the owner sends a message with an attachment. The reply must name the attachment, carry the project's registry `webhook_id`, and appear as `live-claude-claude` or `live-codex-codex` (with an optional ` · N%` suffix).
5. The owner mentions the bot in the Claude channel. The message must reach the root client, and no webhook reply may follow, so the mention reaches root only.
6. Cleanup runs even when an assertion fails, and on `SIGINT`/`SIGTERM`. It stops both sessions, deletes both webhooks, stops the Router, deletes both channels, kills the private tmux server and any process naming the temp directory, and removes the temp directory with its key files and token. The test then fails if any channel or webhook still resolves in Discord or the temp directory remains.

Without the Live Gate the test is reported skipped before it creates anything. `harness-safety.test.js` verifies this with placeholder secrets under the fail-closed preload.

## CI Behavior

GitHub Actions runs on pushes to `main`, on every `pull_request`, nightly (`schedule`, 04:00 UTC) and on demand (`workflow_dispatch`). A new push to a pull request cancels that PR's run in progress (`concurrency` group `e2e-<PR number or ref>`); runs on `main`, nightly and manual runs are never cancelled. Every job uses Local Fakes and needs no live Discord, Claude, Codex, Keychain, OAuth, or npm-network credentials, and every step uses only actions published under `actions/`. `tests/e2e/ci-contract.test.js` asserts each job's shape, and breaks each rule on purpose to prove it is checked.

| Job | Runs on | What it does | Can fail the PR |
| --- | --- | --- | --- |
| `changes` | Linux | Decides whether a pull request changes only documentation | Yes |
| `docs-only-e2e` | Linux, Node 22, Python 3.11 | Documentation-only PRs: the documentation and contract tests | Yes |
| `local-fake-e2e` | Linux, Node 22, Python 3.11, two shards | Full suite, split by test file, with `npm ci --omit=optional` | Yes, every shard |
| `windows-e2e` | Windows, Python 3.11, five shards; Node 24 on pull requests, Node 22 and 24 otherwise | Full suite, split by test file | Yes, every shard |
| `macos-e2e` | macOS, Node 22, `/usr/bin/python3` 3.9, two shards | Python floor checks, then the full suite split by test file, with `npm ci --omit=optional` | Yes, every shard |
| `e2e-result` | Linux | One check that passes only when every job above passed or was skipped | Yes |

The Linux and macOS jobs fail if `koffi` or another native Windows package is installed. Every sharded job uploads each shard's per-file report from `CCDM_E2E_REPORT_DIR` (`local-fake-e2e-report-shard-1`, `windows-e2e-report-node-24-shard-1`, `macos-e2e-report-shard-1` and so on).

`changes` diffs the pull request's merge commit against its first parent (`git diff --name-only HEAD^1 HEAD`, from a `fetch-depth: 2` checkout). When every changed file is under `docs/` or `.mex/` or ends in `.md`, the run is documentation-only: `docs-only-e2e` runs `documentation-audit.test.js`, `ci-contract.test.js`, `checkout-contract.test.js` and every other test file that reads a tracked Markdown file, and the three full-suite jobs are skipped. Any other change, an empty diff, and every push, nightly or manual run take the full suite. `ci-contract.test.js` runs the job's own script against sample file lists, and fails if a test file that reads a tracked Markdown file is missing from `docs-only-e2e`. Because the jobs that run differ from run to run, protect the branch with the `e2e-result` check rather than the per-shard checks.

On pull requests, `windows-e2e` runs Node 24 while Linux and macOS run Node 22, so every PR covers both Node versions; pushes to `main`, the nightly run, manual runs and pull requests labelled `ci:full` run Windows on both Node 22 and Node 24. The label is read when the run starts: add `ci:full` before pushing, or start the workflow by hand on the branch (`workflow_dispatch`), which always runs both. The checks are named `windows-e2e (Node 24, shard 1)` and so on, each stopped at 45 minutes (`timeout-minutes: 45`).

`tests/shard.mjs` splits the suite by test file and needs no list: `node tests/shard.mjs <shard> <shards>` prints the files of one shard. Files with a duration in `tests/e2e/timings.json` are packed longest first, each into the shard with the least total so far; files without one, such as a new test file, are dealt round-robin by path after them. Every `tests/e2e/**/*.test.js` lands in exactly one shard; `ci-contract.test.js` runs `tests/shard.mjs` for every shard of every job and fails if a file is in no shard or in two. To change a job's number of shards, change its `SHARDS` and its matrix's `shard` list together. `timings.json` holds a default duration per file (`files`) and per-platform durations (`platforms.win32` and so on) that win on that platform. To refresh it, download a green run's report artifacts and run `node tests/shard.mjs --update-timings <dir>...`; it averages each platform's `summary.json` files and keeps the slowest platform as the default. `tests/run-e2e.mjs` reads the same file, so a fresh CI runner starts the slowest files first.

Linux and macOS shards leave `CCDM_E2E_JOBS` at the POSIX default (CPU count minus 1: three files at a time on a 4-vCPU Linux runner, two on a 3-vCPU macOS runner). Each Windows shard leaves `CCDM_E2E_JOBS` at the runner's Windows default (`cpus - 2`, two files at a time on a 4-vCPU runner; forcing four saturated the runner and caused timeouts) with the Windows per-file deadline of 10 minutes, and turns the rerun step on (`CCDM_E2E_NO_RERUN=0`), so it handles an intermittent failure the way the Linux and macOS jobs do: a file that fails is queued for one rerun as soon as it ends, and one that then passes is printed as `=== FLAKY` and recorded with `flaky: true` in `summary.json`, and the job stays green. A rerun joins the files still waiting in duration order, with the per-file deadline again, and the runner has no cap on how many files it reruns. A file that timed out is not rerun.

Every test skipped on Windows has an entry in `tests/e2e/windows-skip-budget.json` (see Running on Windows) with a `category` from a closed list: `darwin-only`, `posix-signals`, `tmux-backend`, `posix-pair`, `windows-refused-d2` and `posix-only-behaviour`. `ci-contract.test.js` fails if that list grows or an entry has another category or none. A skip that fits none of them is a test that has to run on Windows: fix it in the slice that owns the feature, do not widen the budget.

`macos-e2e` is the main Mac regression guard during the port. `CCDM_PYTHON` and the front of `PATH` select the Mac's own Python. `tmux`, `zsh`, `launchctl`, `security`, `ps` and `curl` stay fake in the Local Fake suite; no test runs the real `launchctl` or `security`. The one exception for real tools is `macos-real-tools.test.js`, which runs today's tmux command shapes against Homebrew tmux and real zsh, with `TMUX` unset and `TMUX_TMPDIR` inside its workspace, so it cannot reach your own tmux server.

The Python floor on the Mac is 3.9. The job runs `vermin --target=3.9- --eval-annotations --violations scripts/` (the trailing `-` means "3.9 or later"; without it vermin demands exactly 3.9). vermin cannot tell an `X | Y` annotation from a bitwise `|` and does not read shell scripts, so `support/python_floor.py annotations` rejects such an annotation without `from __future__ import annotations`, in `.py` files and in the `<<'PY'` heredocs of `.sh` files, and fails a heredoc that does not parse on 3.9. `support/python_floor.py imports` imports every module under `scripts/ccdmlib/`, which catches a top-level `import msvcrt`, and the job loads the Python service entry points.
## Hardcoded-Boundary Inventory

- `/tmp/cc-context-<state>` was the retired nickname rate-limit file outside fixture `TMPDIR`. Tests use unique state directory basenames, assert that no such file is written, and clean up explicitly.
- Shell builtin `kill` is not intercepted. Stop/restart tests constrain fake process discovery to harness-owned placeholder PIDs and assert observable process cleanup instead of command-order internals.

## Extraction Follow-Ups

Instruction-only root-agent workflows are outside issue #4 until they are extracted into deterministic executable surfaces. Follow-up extraction work should cover the conversational steps of register and deregister (their webhook steps are already the executable `router.js ensure-webhook`/`delete-webhook` admin commands), polls, and context report. Those workflows remain documented root-agent conversation behavior, not Default CI Suite coverage.

## Adding Scenarios

Add scenarios through public executable surfaces and harness helpers. Start with one behavior in `node:test`, use a fresh Test Workspace by default, seed fixture state through public helpers, and assert observable outputs such as exit status, stdout/stderr, registry changes, fixture state, fake Discord requests, or diagnostics.

When adding coverage, update `tests/e2e/SCENARIO_MATRIX.md` with either a `Covered` row naming the scenario or a `Deferred` row with the reason and follow-up. Keep Local Fakes as the default boundary, use child-scoped `NODE_OPTIONS` only for child processes under test, and document any new hardcoded boundary that cannot be redirected safely.
