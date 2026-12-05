"""The private control socket, `<state>/control.sock` (0600), that serves `threads.sh`;
on Windows, the authenticated pipe of `ccdmlib.platform.control`.

One JSON request line in, one JSON response line out:
`{"op": "create", "project", "name", "flags": {...}, "first_message"}` gets
`{"ok": true, "result": {...}}` or `{"ok": false, "error": {"code", "message"}}`,
where code `invalid` means the request created nothing.
`{"op": "stop_threads", "project"}` stops each of the project's booting, live
and queued thread sessions as `stopped/operator`, and answers
`{"ok": true, "result": {"stopped": [thread ids]}}`. `{"op": "list", "project"}`
answers `{"ok": true, "result": {"threads": [...]}}`, each with its provider
and model, state, stop or close reason and idle seconds; `project` may be
null for every project. `{"op": "stop_thread", "thread_id"}` stops one
thread's session as `stopped/operator`. `{"op": "restart_thread", "thread_id",
"flags"}` applies validated overrides and starts it, `park_thread` runs its
`/park` as the owner, and `close_thread` runs its `/close` as the owner,
answering
`{"ok": true, "result": {"thread_id", "project", "name", ...}}`. The server thread
hands each request to the worker loop as an internal `control` frame, so the
store and the Router link are only ever used from that loop.
"""

from __future__ import annotations

import os
from pathlib import Path
import queue
import threading

from ccdmlib.cli import _launch
from ccdmlib.platform import control as channel

from . import boot, capacity, commands, creation, history, lifecycle, registry, reminders, store, turns
from .link import LinkError


SOCKET_NAME = "control.sock"
PIPE_NAME = "supervisor"
REPLY_TIMEOUT_SECONDS = 60


def _send(connection, response: dict) -> None:
    try:
        connection.write_frame(response)
    except OSError:
        pass


def _error(code: str, message: str) -> dict:
    return {"ok": False, "error": {"code": code, "message": message}}


class ControlServer:
    def __init__(self, state_dir: Path, post):
        self.post = post
        self.listener = channel.Listener(state_dir, SOCKET_NAME, PIPE_NAME, REPLY_TIMEOUT_SECONDS)
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        while True:
            try:
                connection = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self._answer, args=(connection,), daemon=True).start()

    def _answer(self, connection) -> None:
        with connection:
            try:
                connection.authenticate()
            except OSError:
                return
            try:
                request = connection.read_frame()
            except (OSError, ValueError):
                request = None
            if not isinstance(request, dict):
                return _send(connection, _error("invalid", "the request is not a JSON object"))
            replies: queue.Queue = queue.Queue(maxsize=1)
            self.post({"type": "internal", "event": "control", "request": request, "reply": replies.put})
            try:
                response = replies.get(timeout=REPLY_TIMEOUT_SECONDS)
            except queue.Empty:
                response = _error("timeout", "the thread supervisor did not answer in time")
            _send(connection, response)

    def close(self) -> None:
        self.listener.close()


def stop_threads(context, project) -> dict:
    """Operator stops: the project's running and queued thread sessions, never
    restarted on their own. A thread whose launcher still runs is stopped once
    it exits, as a single `stop_thread` is."""
    if not isinstance(project, str) or not project:
        return _error("invalid", "stop_threads needs a project")
    stopped = []
    rows = context.db.execute("SELECT * FROM threads WHERE project=? AND state IN ('booting', 'live', 'queued')",
                              (project,)).fetchall()
    for row in rows:
        launching = context.boots.get(row["thread_id"])
        if launching and not launching.launched:
            launching.deferred_stops.append({"type": "internal", "event": "control", "reply": lambda _response: None,
                                             "request": {"op": "stop_thread", "thread_id": row["thread_id"]}})
        else:
            _operator_stop(context, row)
        stopped.append(row["thread_id"])
    return {"ok": True, "result": {"stopped": stopped}}


def _operator_stop(context, row) -> None:
    lifecycle.stop_session(context, row)
    store.finish_boot(context.db, row["thread_id"], "stopped", "operator")


def list_threads(context, project) -> dict:
    """Every bound thread, or ``project``'s: what it runs with (or would), its state and how long it has idled."""
    current = registry.load(context.project_root)
    if project is not None and not registry.project(current, project):
        return _error("invalid", f"unknown project {project!r}")
    threads = []
    for row in context.db.execute("SELECT * FROM threads ORDER BY project, created_at, thread_id"):
        if project is not None and row["project"] != project:
            continue
        settings = registry.resolved_settings(registry.project(current, row["project"]) or {}, row)
        running = row["state"] in ("booting", "live", "queued")
        last = max(stamp for stamp in (row["created_at"], row["last_owner_activity_at"], row["last_agent_reply_at"])
                   if stamp)
        threads.append({
            "project": row["project"], "name": row["name"], "thread_id": row["thread_id"],
            "provider": (row["resolved_provider"] if running else None) or settings["provider"],
            "model": (row["resolved_model"] if running else None) or settings["model"],
            "state": row["state"], "reason": row["stop_reason"] or row["close_reason"],
            "idle_seconds": max(0, int(capacity.age_seconds(last))),
        })
    return {"ok": True, "result": {"threads": threads}}


def _summary(context, thread_id: str, **extra) -> dict:
    row = store.thread(context.db, thread_id)
    return {"ok": True, "result": {"thread_id": thread_id, "project": row["project"], "name": row["name"],
                                   "state": row["state"], **extra}}


def stop_thread(context, row) -> dict:
    """An operator stop of one thread's running or queued session; any other thread is left as it is."""
    running = row["state"] in ("booting", "live", "queued")
    if running:
        _operator_stop(context, row)
    elif lifecycle.session_running(row["thread_id"]):
        # A stopped thread whose processes survived an earlier stop: end them,
        # so a retried stop frees the thread for its next boot.
        lifecycle.stop_session(context, row)
        running = True
    return _summary(context, row["thread_id"], stopped=running)


def _as_owner(command: str):
    """The thread's in-thread command, as the owner sends it; a launch still
    running defers it as it would the message."""
    def run(context, row) -> dict:
        commands.on_thread_command(context, {"type": "event", "event": "thread_command", "command": command,
                                             "thread_id": row["thread_id"], "project": row["project"],
                                             "author": {"is_owner": True}, "message_id": None})
        return _summary(context, row["thread_id"])
    return run


def restart_thread(context, row, flags: dict | None, keep_history: bool = False) -> dict:
    """Restart through the normal path, optionally applying overrides first.

    A provider or account override starts a fresh provider conversation, as
    the same change does through `/config`; model and effort alone keep the
    current conversation and restart with `--resume`. ``keep_history`` transfers
    a Claude conversation into the new account home, verifies the copy, resumes
    it there, and removes the original transcript once the resumed session is
    live and re-verified.
    """
    if flags is not None and not isinstance(flags, dict):
        return _error("invalid", "flags must be an object")
    if not isinstance(keep_history, bool):
        return _error("invalid", "keep_history must be true or false")
    flags = flags or {}
    if set(flags) - set(creation.FLAGS):
        return _error("invalid", f"unknown flag {sorted(set(flags) - set(creation.FLAGS))[0]}")
    changes = {field: flags[field] for field in creation.FLAGS if flags.get(field) is not None}
    if flags and not changes:
        return _error("invalid", "at least one setting is required")
    if keep_history and not changes:
        return _error("invalid", "--keep-history needs an account change")
    if not changes:
        return _as_owner("restart")(context, row)

    current = registry.load(context.project_root)
    entry = registry.project(current, row["project"]) or {}
    merged = {field: row[field] for field in creation.FLAGS}
    merged.update(changes)
    try:
        creation.validate(current, row["project"], row["name"], merged)
    except creation.Invalid as error:
        return _error("invalid", str(error))

    if keep_history:
        if set(changes) != {"account"}:
            return _error("invalid", "--keep-history needs an account change and no other setting")
        if ((row["resolved_provider"] and row["resolved_provider"] != "claude")
                or registry.resolved_settings(entry, merged)["provider"] != "claude"):
            return _error("invalid", "--keep-history is currently available only for Claude accounts")
        if not row["provider_conversation_id"] or not row["provider_home"]:
            return _error("invalid", "this thread has no saved Claude conversation to copy")
        account_home = registry.accounts(current, "claude").get(changes["account"])
        if not isinstance(account_home, str) or not account_home:
            return _error("invalid", f"unknown Claude account alias {changes['account']!r}")
        target_home = Path(os.path.abspath(_launch.expand_path(account_home)))
        if not target_home.is_dir():
            return _error("invalid", f"the Claude account home {target_home} is missing")
        project_path = entry.get("path")
        if not isinstance(project_path, str) or not project_path or project_path.startswith("remote:"):
            return _error("invalid", f"project {row['project']!r} has no path")
        project_path = _launch.expand_path(project_path)

    fresh = ("provider" in changes or "account" in changes) and not keep_history
    was_running = row["state"] in ("booting", "live")
    if was_running:
        lifecycle.stop_session(context, row)
    updates = {**changes, "pending_config": None}
    if fresh:
        updates["provider_conversation_id"] = None
    migration = None
    if keep_history:
        try:
            migration = history.migrate_claude_history(
                state_dir=context.state_dir,
                thread_id=row["thread_id"],
                project_path=project_path,
                session_id=row["provider_conversation_id"],
                source_home=Path(row["provider_home"]),
                target_home=target_home,
            )
        except (OSError, history.HistoryMigrationError) as error:
            # The stopped session still belongs to the old account; bring it
            # back rather than leave a running thread down after a transfer failure.
            if was_running:
                boot.start(context, store.thread(context.db, row["thread_id"]), None, starter="")
            return _error("failed", str(error))
        updates["provider_home"] = str(target_home)
    store.update(context.db, row["thread_id"], **updates)
    if keep_history and migration is not None:
        try:
            history.stage_source_cleanup(context.state_dir, row["thread_id"], migration)
        except OSError:
            pass
    elif fresh:
        history.clear_source_cleanup(context.state_dir, row["thread_id"])
    if fresh or keep_history:
        reminders.emit(context, "conversation_reset", row)
        turns.reset(context, row["thread_id"])
    listed = " · ".join(f"{field} {value}" for field, value in changes.items())
    if fresh:
        message = f"Settings saved: {listed}. Starting a fresh conversation in this thread."
    elif keep_history:
        message = f"Settings saved: {listed}. Moving this conversation to the new account and resuming it here."
    else:
        message = f"Settings saved: {listed}. Restarting this thread's session."
    try:
        context.link.call("thread_notice", {"channel_id": row["thread_id"], "text": message})
    except LinkError:
        pass
    boot.start(context, store.thread(context.db, row["thread_id"]), None, starter="")
    return _summary(context, row["thread_id"], restarting=True)


def park_thread(context, row) -> dict:
    """Run `/park` as the owner, refusing closed threads so CLI park never
    unarchives a closed thread or resurrects a deregistered/moved one."""
    if row["state"] == "closed":
        return _error("invalid", f"thread '{row['name']}' is closed ({row['close_reason'] or 'closed'})")
    return _as_owner("park")(context, row)


THREAD_OPS = {"stop_thread": stop_thread, "park_thread": park_thread, "close_thread": _as_owner("close")}


def handle(context, request: dict) -> dict:
    op = request.get("op")
    if op == "stop_threads":
        return stop_threads(context, request.get("project"))
    if op == "list":
        return list_threads(context, request.get("project"))
    if op == "restart_thread":
        thread_id = request.get("thread_id")
        row = store.thread(context.db, thread_id) if isinstance(thread_id, str) else None
        if not row:
            return _error("invalid", f"no bound thread {thread_id!r}")
        return restart_thread(context, row, request.get("flags") or {}, request.get("keep_history", False))
    if op in THREAD_OPS:
        thread_id = request.get("thread_id")
        row = store.thread(context.db, thread_id) if isinstance(thread_id, str) else None
        if not row:
            return _error("invalid", f"no bound thread {thread_id!r}")
        return THREAD_OPS[op](context, row)
    if op != "create":
        return _error("invalid", f"unknown op {op!r}")
    flags = request.get("flags") if isinstance(request.get("flags"), dict) else {}
    try:
        result = creation.create(context, request.get("project"), request.get("name"), flags,
                                 request.get("first_message"), "root", "root")
    except creation.Invalid as error:
        return _error("invalid", str(error))
    except creation.Failed as error:
        return _error("failed", str(error))
    return {"ok": True, "result": result}


def on_control(context, frame: dict) -> None:
    """The worker loop's side: answer one control request, always. A
    `stop_thread`, `restart_thread`, `park_thread`, or `close_thread` that
    arrives while the thread's launcher still runs waits for it to exit, as an
    in-thread command does, so the action never races the launch."""
    request = frame.get("request") or {}
    thread_id = (request.get("thread_id")
                 if request.get("op") in ("stop_thread", "restart_thread", "park_thread", "close_thread") else None)
    launching = context.boots.get(thread_id) if isinstance(thread_id, str) else None
    if launching and not launching.launched:
        launching.deferred_stops.append(frame)
        return
    try:
        response = handle(context, request)
    except Exception as error:  # The client must hear back, whatever failed.
        response = _error("failed", str(error))
    frame["reply"](response)


def request(state_dir: Path, payload: dict) -> dict:
    """The client's side: one request to a running worker. Raises OSError when
    no worker serves the channel, ValueError on a malformed answer."""
    with channel.Client(state_dir, SOCKET_NAME, PIPE_NAME, REPLY_TIMEOUT_SECONDS + 5) as client:
        client.write_frame(payload)
        response = client.read_frame()
    if not isinstance(response, dict):
        raise ValueError("the thread supervisor's answer is not a JSON object")
    return response
