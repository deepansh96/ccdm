"""In-thread commands the Router hands the supervisor as `thread_command`.

Each affects only its own thread. `/restart` relaunches the session into the
same provider conversation and `/clear` relaunches it fresh; both are open to
the owner and guests, and only the owner's reopens a closed thread. `/close`
is the owner's: the acknowledgement is posted first (a post after archiving
would unarchive the thread), `pending_close` is set, the thread is archived
through `thread_update`, the session stops, and the row is
`closed/close-command`. `/park` is also the owner's: it stops the session and
closes the thread's reminders without archiving the thread, leaving the row
`stopped/operator` so it stays unarchived and resumes normally on the next
message. `/compact`, `/pause` and `/unpause` reach the supervisor
only when the thread has no live session. `/model`, from the owner or a
guest, lists the thread's model, thinking level and account. Every answer is a root-bot notice.
A `/restart`, `/clear`, `/close` or `/park` that arrives while the thread's launcher
still runs waits for it to exit, so a stop never races a launch.
"""

from __future__ import annotations

import json
import os
import sys

from . import boot, config, lifecycle, model_info, reminders, store, turns
from .clock import now
from .link import LinkError


NO_LIVE_SESSION = "No live session in this thread."
OWNER_ONLY_CLOSE = "Only the owner can close this thread."
OWNER_ONLY_PARK = "Only the owner can park this thread."
OWNER_ONLY_REOPEN = "Only the owner can reopen a closed thread."
ALREADY_CLOSED_PARK = "This thread is closed. Send a message here to reopen it."
RESTARTING = "Restarting this thread's session."
CLEARING = "Starting a fresh conversation in this thread."
CLOSING = "Closing this thread."
PARKING = "Parked this thread; send a message here to resume."


def _log(message: str) -> None:
    print(f"thread-supervisor: {message}", file=sys.stderr, flush=True)


def _notice(context, thread_id: str, text: str) -> None:
    try:
        context.link.call("thread_notice", {"channel_id": thread_id, "text": text})
    except LinkError as error:
        _log(f"thread {thread_id}: the notice failed: {error.code}")


def on_thread_command(context, event: dict) -> None:
    thread_id = event.get("thread_id")
    if not isinstance(thread_id, str):
        return
    row = store.thread(context.db, thread_id)
    if not row or row["project"] != event.get("project"):
        return
    owner = bool((event.get("author") or {}).get("is_owner"))
    command = event.get("command")
    if command in ("compact", "pause", "unpause"):
        return _notice(context, thread_id, NO_LIVE_SESSION)
    if command == "model":  # Read-only, so it never waits for a launch.
        return model_info.on_thread_model(context, row)
    launching = context.boots.get(thread_id)
    changes_config = command == "config" and str(event.get("args") or "").strip()
    # Refuse unauthorized owner-only commands immediately so a guest cannot
    # overwrite an owner's deferred command while a launch is in flight.
    if not owner:
        if command == "close":
            return _notice(context, thread_id, OWNER_ONLY_CLOSE)
        if command == "park":
            return _notice(context, thread_id, OWNER_ONLY_PARK)
        if changes_config:
            return config.on_thread_config(context, row, owner, event)
    if (command in ("restart", "clear", "close", "park") or changes_config) and launching and not launching.launched:
        launching.deferred = event  # The latest one wins.
        return
    if command == "config":
        config.on_thread_config(context, row, owner, event)
    elif command in ("restart", "clear"):
        _relaunch(context, row, owner, fresh=command == "clear")
    elif command == "close":
        _close(context, row, owner, event)
    elif command == "park":
        _park(context, row, owner)


def _relaunch(context, row, owner: bool, fresh: bool) -> None:
    thread_id = row["thread_id"]
    if row["state"] == "closed" and not owner:
        return _notice(context, thread_id, OWNER_ONLY_REOPEN)
    _notice(context, thread_id, CLEARING if fresh else RESTARTING)
    lifecycle.stop_session(context, row)
    if fresh:
        store.update(context.db, thread_id, provider_conversation_id=None)
        turns.reset(context, thread_id)
    # The command itself is never a turn: the new session gets no trigger and no starter.
    boot.start(context, store.thread(context.db, thread_id), None, starter="")


def _close(context, row, owner: bool, event: dict) -> None:
    thread_id = row["thread_id"]
    if not owner:
        return _notice(context, thread_id, OWNER_ONLY_CLOSE)
    _notice(context, thread_id, CLOSING)
    # Reactions cannot change in an archived thread: the ⏳ goes first.
    turns.before_archive(context, thread_id)
    store.update(context.db, thread_id, pending_close=json.dumps({"message_id": event.get("message_id"),
                                                                  "requested_at": now()}))
    try:
        context.link.call("thread_update", {"thread_id": thread_id, "archived": True})
    except LinkError as error:
        _log(f"thread {thread_id}: archiving for /close failed: {error.code}")
    if os.environ.get("CCDM_THREAD_FAIL_AFTER_PENDING_CLOSE") == "1":
        # Tests only: the worker dies between recording the close and finishing it.
        os._exit(70)
    lifecycle.finish_close(context, store.thread(context.db, thread_id) or row)


def _park(context, row, owner: bool) -> None:
    """Stop the session and quiet reminders without archiving the thread."""
    thread_id = row["thread_id"]
    if not owner:
        return _notice(context, thread_id, OWNER_ONLY_PARK)
    if row["state"] == "closed":
        if row["close_reason"] not in ("deregistered", "project-moved"):
            _notice(context, thread_id, ALREADY_CLOSED_PARK)
        return
    _notice(context, thread_id, PARKING)
    lifecycle.stop_session(context, store.thread(context.db, thread_id) or row)
    store.finish_boot(context.db, thread_id, "stopped", "operator")
    store.update(context.db, thread_id, close_reason=None, pending_config=None, pending_close=None)
    reminders.emit(context, "conversation_closed", row)
