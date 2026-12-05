"""Start and boot handoff: from a thread's first eligible message to a live session.

An owner or guest message in a registered or stopped thread, or an owner
message in a closed one, gets 👀, sets the row `booting`, and launches
the thread launcher; a thread with a provider conversation resumes it
with `--resume`.
Every owner or guest message the Router hands the supervisor while the thread
boots is buffered. On `thread_session_live` the bootstrap, holding the
preamble, the starter and those messages, is written atomically for the
session's channel server, 👀 comes off, and the row is `live`. A launch that
fails, times out or exits early takes 👀 off, posts a one-line reason, and
leaves the row `stopped/start-failed`; the next eligible message retries.
A Codex thread is first given its own app-server port, recorded on the row.
A thread created with a first message starts at once, with no trigger
message (so no 👀) and that message as its starter. Every start is admitted
through its provider's session cap first; a queued thread buffers its
messages until the queue starts it. A live session the Router loses
(`thread_session_revoked`, other than `replaced`) is `stopped/crashed`, so the
next eligible message resumes it.
On the ccdm-host backend the worker's first launch waits, up to 90 seconds,
for ccdm-host to answer: at logon the worker can be up before the host is.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import itertools
import json
import os
from pathlib import Path
import re
import sys
import threading
import time

from ccdmlib.cli import start_thread_session
from ccdmlib.platform import session_host

from . import capacity, history, lifecycle, ports, registry, store, turns
from .clock import now
from .link import LinkError
from .paths import router_state_dir, write_private


EYES = "👀"
DRIVERS = ("owner", "guest")
# Thread commands are the supervisor's or the session's, never a boot trigger.
COMMAND = re.compile(r"^/(?:close|park|config|model|restart|clear|compact|pause|unpause)(?:\s|$)")
DEFAULT_BOOT_TIMEOUT_SECONDS = 120
NOTICE_LIMIT = 300
HOST_WAIT_SECONDS = 90
HOST_POLL_SECONDS = 1.0
# For tests only: divides the wait for ccdm-host and its poll interval.
HOST_WAIT_TIME_SCALE_VARIABLE = "CCDM_THREAD_HOST_WAIT_TIME_SCALE"
_boot_ids = itertools.count(1)
_host_wait = threading.Lock()
_host_waited = False


@dataclass
class Boot:
    """One launch attempt, kept in memory from start until its launcher exits."""
    id: int
    project: str
    # None for a start a creation request's first message admitted.
    trigger_message_id: str | None
    starter: str
    live: bool = False
    launched: bool = False
    # The latest `thread_command` that arrived while the launcher ran, replayed when it exits.
    deferred: dict | None = None
    # Every other stop that arrived meanwhile (an archive, a delete, a ✅
    # /config, a project change, a bulk operator stop), replayed in order
    # when it exits, so no stop races the launcher's own cleanup.
    deferred_events: list = field(default_factory=list)
    # Every operator `stop_thread` that arrived meanwhile, each replayed (and
    # so answered) after the deferred command, whatever else happens.
    deferred_stops: list = field(default_factory=list)


def drop(context, thread_id: str) -> Boot | None:
    """Forget a thread's boot. Its deferred events and operator stops are
    replayed, never lost; each stop has a client waiting on its answer.
    A non-live boot also removes the 👀 reaction it placed on its trigger."""
    boot = context.boots.pop(thread_id, None)
    if boot:
        if not boot.live and boot.trigger_message_id:
            _react(context, thread_id, boot.trigger_message_id, remove=True)
            boot.trigger_message_id = None
        events, boot.deferred_events = boot.deferred_events, []
        stops, boot.deferred_stops = boot.deferred_stops, []
        for frame in [*events, *stops]:
            context.link.post(frame)
    return boot


def defer(context, thread_id: str, frame: dict) -> bool:
    """Hold ``frame`` until the thread's launcher exits, when one still runs;
    False when there is none and the caller may act now."""
    launching = context.boots.get(thread_id)
    if launching is None or launching.launched:
        return False
    launching.deferred_events.append(frame)
    return True


def boot_timeout_seconds() -> float:
    value = os.environ.get("CCDM_THREAD_BOOT_TIMEOUT_S")
    try:
        seconds = float(value) if value else DEFAULT_BOOT_TIMEOUT_SECONDS
    except ValueError:
        seconds = DEFAULT_BOOT_TIMEOUT_SECONDS
    return seconds if seconds > 0 else DEFAULT_BOOT_TIMEOUT_SECONDS


def _host_wait_time_scale() -> float:
    try:
        scale = float(os.environ.get(HOST_WAIT_TIME_SCALE_VARIABLE) or 1)
    except ValueError:
        return 1.0
    return scale if scale > 0 else 1.0


def _host_answers() -> bool:
    try:
        session_host.list_sessions()
    except session_host.SessionHostError:
        return False
    return True


def wait_for_session_host(env) -> None:
    """Before this worker's first launch on the ccdm-host backend, wait until
    ccdm-host answers, at most HOST_WAIT_SECONDS. The worker's task and the
    host's both start at logon, in no order, and a launch with no host fails.
    A host that answers at once costs no wait, and one that never answers
    leaves the launch to fail as it would have. Launches that arrive during
    the wait share it; no later launch waits. With tmux there is no host."""
    global _host_waited
    if _host_waited:
        return
    with _host_wait:
        if _host_waited:
            return
        try:
            hosted = session_host.backend_name(env) == "ccdm-host"
        except session_host.SessionHostError:
            hosted = False
        if hosted and not _host_answers():
            scale = _host_wait_time_scale()
            _log(f"ccdm-host does not answer yet; waiting up to {HOST_WAIT_SECONDS} s before the first thread launch")
            deadline = time.monotonic() + HOST_WAIT_SECONDS / scale
            answered = False
            while not answered:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(HOST_POLL_SECONDS / scale, remaining))
                answered = _host_answers()
            _log("ccdm-host answers; launching" if answered
                 else f"ccdm-host did not answer after {HOST_WAIT_SECONDS} s; launching anyway")
        _host_waited = True


def bootstrap_path(project: str, thread_id: str) -> Path:
    return router_state_dir() / "launches" / project / "threads" / thread_id / "bootstrap.json"


def _log(message: str) -> None:
    print(f"thread-supervisor: {message}", file=sys.stderr, flush=True)


def _addresses_root(context, content: str) -> bool:
    return bool(context.bot_user_id) and re.search(rf"<@!?{re.escape(context.bot_user_id)}>", content) is not None


def _react(context, thread_id: str, message_id: str | None, remove: bool = False) -> None:
    if message_id is None:
        return
    try:
        context.link.call("thread_react", {"channel_id": thread_id, "message_id": message_id, "emoji": EYES,
                                           **({"remove": True} if remove else {})})
    except LinkError as error:
        _log(f"thread {thread_id}: {'removing' if remove else 'adding'} {EYES} failed: {error.code}")


def _starter(context, row, parent_channel_id: str | None) -> str:
    """A thread started from a message has that message's id; read it from the parent."""
    if not parent_channel_id:
        return ""
    try:
        message = context.link.call("thread_message_get", {"channel_id": parent_channel_id,
                                                           "message_id": row["thread_id"]})
    except LinkError as error:
        if error.code != "not_found":
            _log(f"thread {row['thread_id']}: the starter message could not be read: {error.code}")
        return ""
    store.update(context.db, row["thread_id"], starter_message_id=row["thread_id"])
    return str((message or {}).get("content") or "")


def _payload(event: dict) -> str:
    author = event.get("author") or {}
    return json.dumps({
        "message_id": event.get("message_id"), "author": {"id": author.get("id"), "name": author.get("name")},
        "content": str(event.get("content") or ""), "attachments": event.get("attachments") or [],
        "ts": event.get("ts"),
    })


def _note_owner_activity(context, thread_id: str, event: dict) -> None:
    """Only the owner's messages keep a session from idling."""
    if event.get("author_class") != "owner":
        return
    row = store.thread(context.db, thread_id)
    if row and row["project"] == event.get("project"):
        store.update(context.db, thread_id, last_owner_activity_at=now())


def on_thread_message(context, event: dict) -> None:
    turns.on_message(context, event)
    thread_id = event.get("thread_id")
    if not isinstance(thread_id, str) or event.get("author_class") not in DRIVERS:
        return
    if event.get("delivered_to_session"):
        return _note_owner_activity(context, thread_id, event)
    content = str(event.get("content") or "").strip()
    # Root's messages (a bot mention or a native reply to root) are never a thread session's.
    if (event.get("to_root") or COMMAND.match(content) or _addresses_root(context, content)
            or not isinstance(event.get("message_id"), str)):
        return
    row = store.thread(context.db, thread_id)
    if not row or row["project"] != event.get("project"):
        return
    _note_owner_activity(context, thread_id, event)
    if row["state"] in ("booting", "queued"):
        store.buffer_message(context.db, thread_id, event["message_id"], _payload(event), now())
    elif row["state"] in ("registered", "stopped") or (row["state"] == "closed" and event["author_class"] == "owner"):
        # Only the owner reopens a closed conversation.
        start(context, row, event)


def start(context, row, trigger: dict | None, starter: str | None = None, backlog: list[dict] = ()) -> None:
    """Launch a thread's session for its ``trigger`` message, or with no
    trigger when a creation request's first message is the ``starter``.
    ``backlog`` holds messages the session gets in its bootstrap ahead of the
    trigger, oldest first (the trigger may be among them)."""
    thread_id, project = row["thread_id"], row["project"]
    current = registry.load(context.project_root)
    entry = registry.project(current, project)
    if not entry:
        return
    resolved = registry.resolved_settings(entry, row)
    codex = resolved["provider"] == "codex"
    pending = [*backlog, *([trigger] if trigger else [])]
    # The turn is the agent's: a trigger (live, or found by reconcile) or a
    # first message. A queued row noted it when it was queued.
    if row["state"] == "queued":
        pass
    elif trigger:
        # The latest message gets the ⏳.
        turns.note_input(context, thread_id, "guest" if trigger.get("author_class") == "guest" else "owner",
                         message_id=(backlog[-1] if backlog else trigger)["message_id"])
    elif starter:
        turns.note_input(context, thread_id, "starter")
    if not capacity.admit(context, row, resolved, trigger, starter):
        for message in pending:
            store.buffer_message(context.db, thread_id, message["message_id"], _payload(message), now())
        return
    store.begin_boot(context.db, thread_id, resolved)
    trigger_id = trigger["message_id"] if trigger else None
    for message in pending:
        store.buffer_message(context.db, thread_id, message["message_id"], _payload(message), now())
    _react(context, thread_id, trigger_id)
    if starter is None:
        # The parent's starter message goes only into a conversation's first
        # boot; a resumed conversation already has it.
        starter = "" if row["provider_conversation_id"] else _starter(
            context, row, (trigger or {}).get("parent_channel_id") or row["parent_channel_id"])
    boot = Boot(next(_boot_ids), project, trigger_id, starter)
    context.boots[thread_id] = boot
    args = [project, thread_id, "--provider", resolved["provider"]]
    for field in ("account", "model", "effort"):
        if resolved[field]:
            args += [f"--{field}", resolved[field]]
    if row["provider_conversation_id"]:
        # The conversation lives in the home it started in, whatever the project uses now.
        args += ["--resume", row["provider_conversation_id"],
                 *(["--home", row["provider_home"]] if row["provider_home"] else [])]
    env = {**os.environ, "CCDM_THREAD_BOOTSTRAP_FILE": str(bootstrap_path(project, thread_id)),
           "CCDM_THREAD_BOOT_TIMEOUT_S": f"{boot_timeout_seconds():g}"}
    if codex:
        port = ports.allocate(current, store.held_ports(context.db, thread_id))
        if port is None:
            return fail(context, thread_id, boot, f"no free Codex app-server port from {ports.base()}")
        store.update(context.db, thread_id, ws_port=port)
        env["CCDM_THREAD_WS_PORT"] = str(port)

    def launch() -> None:
        try:
            wait_for_session_host(env)
            returncode, stdout, stderr = start_thread_session.run(args, env, str(context.project_root))
            result = {"returncode": returncode, "stdout": stdout, "stderr": stderr}
        except Exception as error:  # The launch thread's frame must reach the worker whatever happens.
            result = {"returncode": 127, "stdout": "", "stderr": f"the thread launcher could not run: {error}"}
        context.link.post({"type": "internal", "event": "launch_exit", "thread_id": thread_id, "boot_id": boot.id,
                           **result})

    threading.Thread(target=launch, daemon=True).start()


def on_session_live(context, event: dict) -> None:
    thread_id = event.get("thread_id")
    if not isinstance(thread_id, str):
        return
    boot = context.boots.get(thread_id)
    row = store.thread(context.db, thread_id)
    if boot is None or not row or row["state"] != "booting":
        return
    messages = [json.loads(buffered["payload"]) for buffered in store.buffered(context.db, thread_id)]
    bootstrap = {
        "preamble": (f'You are the CCDM agent for project "{row["project"]}", serving the Discord thread '
                     f'"{row["name"]}" (thread {thread_id}). This thread is its own conversation: reply only in this '
                     f"thread, passing chat_id {thread_id}."),
        "starter": boot.starter,
        "messages": messages,
        "included_message_ids": [message["message_id"] for message in messages],
    }
    try:
        write_private(bootstrap_path(row["project"], thread_id), json.dumps(bootstrap) + "\n")
    except OSError as error:
        return fail(context, thread_id, boot, f"the bootstrap could not be written: {error.strerror or error}")
    store.finish_boot(context.db, thread_id, "live")
    try:
        history.finalize_source_cleanup(
            context.state_dir,
            thread_id,
            active_home=row["provider_home"],
            active_session_id=row["provider_conversation_id"],
        )
    except OSError as error:
        _log(f"could not remove migrated Claude source transcript for {thread_id}: {error}")
    turns.baseline(context, thread_id)
    boot.live = True
    if boot.launched:
        drop(context, thread_id)
    _react(context, thread_id, boot.trigger_message_id, remove=True)


def on_session_revoked(context, event: dict) -> None:
    """A live thread session the Router lost (it crashed, exited, or its key
    changed) is `stopped/crashed`, freeing its slot, so the next eligible
    message starts it again. A revocation for a session a newer hello
    `replaced`, or while a newer launch runs, is the old session's and changes
    nothing; neither does one for a row that is not live."""
    thread_id = event.get("thread_id")
    if not isinstance(thread_id, str) or event.get("reason") == "replaced" or thread_id in context.boots:
        return
    row = store.thread(context.db, thread_id)
    if not row or row["project"] != event.get("project") or row["state"] != "live":
        return
    _log(f"thread {thread_id}: the Router lost its session ({event.get('reason')}); marking it crashed")
    lifecycle.stop_session(context, row, failed=True)
    store.finish_boot(context.db, thread_id, "stopped", "crashed")


def on_launch_exit(context, frame: dict) -> None:
    thread_id = frame.get("thread_id")
    boot = context.boots.get(thread_id)
    if not boot or boot.id != frame.get("boot_id"):
        return
    # The deferred events go first, in arrival order, then the in-thread
    # command; the operator's stops go last, so an explicit stop is what holds.
    events, boot.deferred_events = boot.deferred_events, []
    stops, boot.deferred_stops = boot.deferred_stops, []
    try:
        _launch_exited(context, thread_id, boot, frame)
    finally:
        for event in events:
            context.link.post(event)
        if boot.deferred:
            context.link.post(boot.deferred)
        for stop in stops:
            context.link.post(stop)


def _launch_exited(context, thread_id: str, boot: Boot, frame: dict) -> None:
    if frame.get("returncode") != 0:
        lines = [line.strip() for line in str(frame.get("stderr") or "").splitlines() if line.strip()]
        return fail(context, thread_id, boot, lines[-1] if lines else f"the launcher exited {frame.get('returncode')}")
    try:
        result = json.loads(str(frame.get("stdout") or "").strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        result = {}
    # A launcher that could not read the session id (say after a --resume)
    # reports none; the known conversation id stays rather than being lost.
    row = store.thread(context.db, thread_id)
    store.update(context.db, thread_id, runtime_pid=result.get("pid"), runtime_tmux=result.get("tmux"),
                 provider_conversation_id=result.get("provider_conversation_id")
                 or (row["provider_conversation_id"] if row else None),
                 provider_home=result.get("provider_home") or (row["provider_home"] if row else None))
    boot.launched = True
    if boot.live:
        drop(context, thread_id)


def fail(context, thread_id: str, boot: Boot, reason: str) -> None:
    drop(context, thread_id)
    store.finish_boot(context.db, thread_id, "stopped", "start-failed")
    store.end_waiting(context.db, thread_id, store.FAILED)
    _react(context, thread_id, boot.trigger_message_id, remove=True)
    line = " ".join(reason.split())
    if len(line) > NOTICE_LIMIT:
        line = line[:NOTICE_LIMIT - 1] + "…"
    try:
        context.link.call("thread_notice", {"channel_id": thread_id,
                                            "text": f"Thread session failed to start: {line}"})
    except LinkError as error:
        _log(f"thread {thread_id}: the start-failure notice failed: {error.code}")
