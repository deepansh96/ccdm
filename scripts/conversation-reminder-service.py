#!/usr/bin/env python3
"""Foreground Project Conversation observer and delivery state service."""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
import uuid

_TEST_STATE = os.environ.get("CCDM_TEST_STATE")
if not (_TEST_STATE and os.path.abspath(__file__).startswith(os.path.dirname(_TEST_STATE))):
    sys.dont_write_bytecode = True  # no __pycache__ beside the scripts
_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from ccdmlib.platform import exe, filelock  # noqa: E402
from ccdmlib.platform.paths import state_root  # noqa: E402
from ccdmlib.platform.private_fs import fix_hint, is_private  # noqa: E402
from ccdmlib.platform.services import service_installed  # noqa: E402
from ccdmlib.platform import commands  # noqa: E402


EVENTS_PATH = Path(__file__).with_name("conversation-reminder-events.py")
SPEC = importlib.util.spec_from_file_location("ccdm_conversation_events", EVENTS_PATH)
EVENTS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(EVENTS)
DISCOVERY_PATH = Path(__file__).with_name("conversation-reminder-discovery.py")
DISCOVERY_SPEC = importlib.util.spec_from_file_location("ccdm_conversation_discovery", DISCOVERY_PATH)
DISCOVERY = importlib.util.module_from_spec(DISCOVERY_SPEC)
DISCOVERY_SPEC.loader.exec_module(DISCOVERY)
READINESS_PATH = Path(__file__).with_name("conversation-reminder-readiness.py")
REGISTRY_UPDATE_PATH = Path(__file__).with_name("registry-update.py")
_READINESS_MODULE = None
_REGISTRY_UPDATE_MODULE = None


def _readiness_module():
    global _READINESS_MODULE
    if _READINESS_MODULE is None:
        spec = importlib.util.spec_from_file_location("ccdm_conversation_readiness", READINESS_PATH)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _READINESS_MODULE = module
    return _READINESS_MODULE


def _registry_update_module():
    global _REGISTRY_UPDATE_MODULE
    if _REGISTRY_UPDATE_MODULE is None:
        spec = importlib.util.spec_from_file_location("ccdm_registry_update", REGISTRY_UPDATE_PATH)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _REGISTRY_UPDATE_MODULE = module
    return _REGISTRY_UPDATE_MODULE
SCHEMA_VERSION = 8
# The first reminder follows a qualifying response by an hour; each further
# ignored reminder waits longer, up to a daily reminder.
FIRST_REMINDER_GAP = timedelta(hours=1)
MAX_REMINDER_GAP = timedelta(hours=24)
CATCH_UP_SPACING = timedelta(seconds=5)
# The root observer and a Codex bridge each report one Discord reaction with
# their own event IDs, moments apart. Copies of the same reaction identity
# inside this window are one acknowledgment; a later re-add is a new one.
REACTION_DUPLICATE_WINDOW = timedelta(minutes=2)
STATES = {"closed", "open-paused", "awaiting-owner"}
CONVERSATION_COLUMNS = {"project", "conversation_id", "channel_id", "identity", "assignment_generation", "owner_id",
                        "state", "revision", "last_ack_at", "last_ack_message_id",
                        "current_interaction_id", "response_message_id", "response_at", "due_at",
                        "reminder_message_id", "cleanup_message_ids", "last_event_order",
                        "reconciliation_status", "checkpoint", "consecutive_reminders"}
# Before v8 a conversation was keyed by project alone; before v7 by its pool bot;
# before v6 it had no streak.
V7_CONVERSATION_COLUMNS = CONVERSATION_COLUMNS - {"conversation_id"}
V6_CONVERSATION_COLUMNS = V7_CONVERSATION_COLUMNS - {"identity"} | {"bot_id"}
V5_CONVERSATION_COLUMNS = V6_CONVERSATION_COLUMNS - {"consecutive_reminders"}
# Both provider adapters must be installed before any channel may receive a
# reminder; there is no Codex-only release.
# Store v8 keys every conversation-scoped table by project and conversation. A
# Channel Conversation's id is its project's channel id. Tables whose key gains
# the conversation are rebuilt; the others gain the column in place.
V8_TABLES = {
    "conversations": """project TEXT NOT NULL, conversation_id TEXT NOT NULL, channel_id TEXT NOT NULL,
        identity TEXT NOT NULL, assignment_generation TEXT NOT NULL, owner_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('closed','open-paused','awaiting-owner')),
        revision INTEGER NOT NULL, last_ack_at TEXT, last_ack_message_id TEXT,
        current_interaction_id TEXT, response_message_id TEXT, response_at TEXT,
        due_at TEXT, reminder_message_id TEXT, cleanup_message_ids TEXT NOT NULL,
        last_event_order TEXT, reconciliation_status TEXT NOT NULL,
        checkpoint INTEGER NOT NULL DEFAULT 0, consecutive_reminders INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(project,conversation_id)""",
    "owner_sources": """project TEXT NOT NULL, conversation_id TEXT NOT NULL, assignment_generation TEXT NOT NULL,
        source_message_id TEXT NOT NULL, kind TEXT NOT NULL,
        PRIMARY KEY(project,conversation_id,assignment_generation,source_message_id)""",
    "qualifications": """project TEXT NOT NULL, conversation_id TEXT NOT NULL, assignment_generation TEXT NOT NULL,
        provider_session_id TEXT NOT NULL, provider_turn_id TEXT NOT NULL,
        kind TEXT NOT NULL, response_message_id TEXT NOT NULL,
        PRIMARY KEY(project,conversation_id,assignment_generation,provider_session_id,
                    provider_turn_id,kind,response_message_id)""",
    "retired_assignments": """project TEXT NOT NULL, conversation_id TEXT NOT NULL,
        assignment_generation TEXT NOT NULL, channel_id TEXT NOT NULL, identity TEXT NOT NULL,
        reason TEXT NOT NULL, retired_at TEXT NOT NULL,
        PRIMARY KEY(project,conversation_id,assignment_generation)""",
    "discoveries": """project TEXT NOT NULL, conversation_id TEXT NOT NULL, assignment_generation TEXT NOT NULL,
        phase TEXT NOT NULL, started_revision INTEGER NOT NULL, watermark_id TEXT, before_id TEXT,
        after_id TEXT, summary_json TEXT NOT NULL, pages_total INTEGER NOT NULL DEFAULT 0,
        reactions_total INTEGER NOT NULL DEFAULT 0, passes INTEGER NOT NULL DEFAULT 0,
        pass_key INTEGER, pass_pages INTEGER NOT NULL DEFAULT 0,
        pass_reactions INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0,
        pending_request TEXT, retry_at TEXT, reason TEXT, basis TEXT,
        PRIMARY KEY(project,conversation_id,assignment_generation)""",
    "catch_ups": """project TEXT NOT NULL, conversation_id TEXT NOT NULL, assignment_generation TEXT NOT NULL,
        marked_at TEXT NOT NULL, PRIMARY KEY(project,conversation_id,assignment_generation)""",
}
V8_COLUMN_TABLES = ("pending_actions", "delivery_intents")
PROVIDER_COMPONENTS = {
    "codex": ("scripts/codex-bridge.js", "scripts/discord-mcp-server.js", "scripts/conversation-reminder-adapter.js"),
    "claude": ("scripts/ccdm-channel-server.js", "scripts/claude-reminder-hook.js",
               "scripts/conversation-reminder-adapter.js"),
    "gemini": ("scripts/gemini-bridge.js", "scripts/discord-mcp-server.js", "scripts/conversation-reminder-adapter.js"),
}


def reminder_gap(sent: int) -> timedelta:
    """Return the wait before the next reminder after `sent` consecutive ignored ones."""
    return FIRST_REMINDER_GAP if sent <= 0 else min(timedelta(hours=2 * sent), MAX_REMINDER_GAP)


def store_path(state_dir: Path) -> Path:
    return state_dir / "conversations.sqlite3"


# How long a command waits for another reminder process to let go of the store.
# A write section ends in one flush to disk: hundredths of a second on macOS and
# Linux, but up to three seconds measured on a loaded Windows machine.
STORE_BUSY_SECONDS = 10


def pool_bot_id(identity: str) -> str | None:
    """Return the pool bot a `pool:<botId>` identity sends as, if it is one."""
    return identity[len("pool:"):] if identity.startswith("pool:") else None


def event_speaker(identity: str) -> str:
    """The `bot_id` an event names for an identity: the pool bot, or the router identity itself."""
    return pool_bot_id(identity) or identity


def backup_store(db: sqlite3.Connection, state_dir: Path, version: int) -> None:
    """Keep a private copy of the store as it was before its first schema change."""
    target = state_dir / f"conversations.v{version}.backup.sqlite3"
    if target.exists():
        return
    temporary = state_dir / f".{target.name}.{os.getpid()}.tmp"
    os.close(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600))
    try:
        copy = sqlite3.connect(temporary)
        try:
            db.backup(copy)
            # A self-contained file: no WAL sidecars to lose beside the backup.
            copy.execute("PRAGMA journal_mode=DELETE")
        finally:
            copy.close()
        os.chmod(temporary, 0o600)
        try:
            os.link(temporary, target)
        except FileExistsError:
            pass
    finally:
        for leftover in (temporary, Path(f"{temporary}-wal"), Path(f"{temporary}-shm")):
            leftover.unlink(missing_ok=True)


def connect(state_dir: Path, create: bool = False) -> sqlite3.Connection | None:
    path = store_path(state_dir)
    existed = path.exists()
    if not existed and not create:
        return None
    if existed and not is_private(path):
        raise ValueError("conversation store permissions are not private")
    if existed and path.stat().st_size == 0:
        raise ValueError("conversation store schema is unsupported")
    EVENTS.private_directory(state_dir)
    db = sqlite3.connect(path, timeout=STORE_BUSY_SECONDS, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=FULL")
    db.execute("PRAGMA secure_delete=ON")
    version = db.execute("PRAGMA user_version").fetchone()[0]
    if version not in (0, 1, 2, 3, 4, 5, 6, 7, SCHEMA_VERSION) or (version == 0 and existed):
        db.close()
        raise ValueError("conversation store schema is unsupported")
    if version == 0:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS conversations (
                project TEXT PRIMARY KEY, channel_id TEXT NOT NULL, bot_id TEXT NOT NULL,
                assignment_generation TEXT NOT NULL, owner_id TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('closed','open-paused','awaiting-owner')),
                revision INTEGER NOT NULL, last_ack_at TEXT, last_ack_message_id TEXT,
                current_interaction_id TEXT, response_message_id TEXT, response_at TEXT,
                due_at TEXT, reminder_message_id TEXT, cleanup_message_ids TEXT NOT NULL,
                last_event_order TEXT, reconciliation_status TEXT NOT NULL,
                checkpoint INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS applied_events (event_id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS owner_sources (
                project TEXT NOT NULL, assignment_generation TEXT NOT NULL,
                source_message_id TEXT NOT NULL, kind TEXT NOT NULL,
                PRIMARY KEY(project,assignment_generation,source_message_id)
            );
            CREATE TABLE IF NOT EXISTS qualifications (
                project TEXT NOT NULL, assignment_generation TEXT NOT NULL,
                provider_session_id TEXT NOT NULL, provider_turn_id TEXT NOT NULL,
                kind TEXT NOT NULL, response_message_id TEXT NOT NULL,
                PRIMARY KEY(project,assignment_generation,provider_session_id,
                            provider_turn_id,kind,response_message_id)
            );
            CREATE TABLE IF NOT EXISTS pending_actions (
                action_id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL,
                message_id TEXT NOT NULL, assignment_generation TEXT NOT NULL,
                completed INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS delivery_intents (
                nonce TEXT PRIMARY KEY, project TEXT NOT NULL, assignment_generation TEXT NOT NULL,
                revision INTEGER NOT NULL, state TEXT NOT NULL, message_id TEXT,
                claimed_at TEXT NOT NULL, retry_at TEXT
            );
            CREATE UNIQUE INDEX active_delivery_intent ON delivery_intents(project)
                WHERE state IN ('sending','uncertain');
            PRAGMA user_version=2;
        """)
        db.execute("INSERT OR IGNORE INTO settings VALUES ('disabled','0')")
    required = {"settings", "conversations", "applied_events", "owner_sources", "qualifications", "pending_actions"}
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not required.issubset(tables) or db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
        db.close()
        raise ValueError("conversation store is corrupt or unsupported")
    # Later columns are validated with the full schema after migrating. An older
    # store may already have them if a concurrent open finished a migration.
    keyed = ({"conversation_id"},) + ((set(),) if version < 8 else ())
    columns = {
        "settings": ({"key", "value"},),
        "conversations": (CONVERSATION_COLUMNS,) + ((V7_CONVERSATION_COLUMNS,) if version < 8 else ()) + (
            (V6_CONVERSATION_COLUMNS,) if version < 7 else ()) + ((V5_CONVERSATION_COLUMNS,) if version < 6 else ()),
        "applied_events": ({"event_id"},),
        "owner_sources": tuple({"project", "assignment_generation", "source_message_id", "kind"} | key
                               for key in keyed),
        "qualifications": tuple({"project", "assignment_generation", "provider_session_id",
                                 "provider_turn_id", "kind", "response_message_id"} | key for key in keyed),
        "pending_actions": tuple({"action_id", "project", "kind", "message_id",
                                  "assignment_generation", "completed"} | key for key in keyed),
    }
    if any({row[1] for row in db.execute(f"PRAGMA table_info({table})")} not in expected
           for table, expected in columns.items()):
        db.close()
        raise ValueError("conversation store schema is unsupported")
    if existed and version < SCHEMA_VERSION:
        backup_store(db, state_dir, version)
    if version == 1:
        db.executescript("""
            CREATE TABLE delivery_intents (
                nonce TEXT PRIMARY KEY, project TEXT NOT NULL, assignment_generation TEXT NOT NULL,
                revision INTEGER NOT NULL, state TEXT NOT NULL, message_id TEXT,
                claimed_at TEXT NOT NULL, retry_at TEXT
            );
            CREATE UNIQUE INDEX active_delivery_intent ON delivery_intents(project)
                WHERE state IN ('sending','uncertain');
            PRAGMA user_version=2;
        """)
    if db.execute("PRAGMA user_version").fetchone()[0] == 2:
        # A retired assignment keeps its own cleanup identity, and its unresolved
        # intents never block delivery for the replacement generation.
        db.executescript("""
            BEGIN IMMEDIATE;
            CREATE TABLE retired_assignments (
                project TEXT NOT NULL, assignment_generation TEXT NOT NULL,
                channel_id TEXT NOT NULL, bot_id TEXT NOT NULL,
                reason TEXT NOT NULL, retired_at TEXT NOT NULL,
                PRIMARY KEY(project,assignment_generation)
            );
            CREATE TABLE retired_leftovers (
                action_id TEXT PRIMARY KEY, project TEXT NOT NULL, assignment_generation TEXT NOT NULL,
                message_id TEXT NOT NULL, reason TEXT NOT NULL
            );
            DROP INDEX active_delivery_intent;
            CREATE UNIQUE INDEX active_delivery_intent ON delivery_intents(project,assignment_generation)
                WHERE state IN ('sending','uncertain');
            PRAGMA user_version=3;
            COMMIT;
        """)
    if db.execute("PRAGMA user_version").fetchone()[0] == 3:
        # Checkpointed history discovery; live events buffer while a scan is active.
        db.executescript("BEGIN IMMEDIATE;" + DISCOVERY.SCHEMA + "PRAGMA user_version=4; COMMIT;")
    if db.execute("PRAGMA user_version").fetchone()[0] == 4:
        # Overdue channels released by discovery or restart reconciliation receive
        # at most one globally spaced catch-up reminder.
        db.executescript("""
            BEGIN IMMEDIATE;
            CREATE TABLE catch_ups (
                project TEXT NOT NULL, assignment_generation TEXT NOT NULL, marked_at TEXT NOT NULL,
                PRIMARY KEY(project,assignment_generation)
            );
            PRAGMA user_version=5;
            COMMIT;
        """)
    if db.execute("PRAGMA user_version").fetchone()[0] == 5:
        # Consecutive ignored reminders drive the backoff. A recorded reminder in an
        # awaiting conversation has already been sent once; its pending due time stays.
        # Re-read the version under the write lock: a concurrent open may have migrated.
        db.execute("BEGIN IMMEDIATE")
        if db.execute("PRAGMA user_version").fetchone()[0] == 5:
            db.execute("ALTER TABLE conversations ADD COLUMN consecutive_reminders INTEGER NOT NULL DEFAULT 0")
            db.execute("""UPDATE conversations SET consecutive_reminders=1
                WHERE reminder_message_id IS NOT NULL AND state='awaiting-owner'""")
            db.execute("PRAGMA user_version=6")
        db.execute("COMMIT")
    if db.execute("PRAGMA user_version").fetchone()[0] == 6:
        # A conversation is keyed by the identity that speaks for its project; every
        # earlier assignment was a pool bot.
        db.execute("BEGIN IMMEDIATE")
        try:
            if db.execute("PRAGMA user_version").fetchone()[0] == 6:
                for table in ("conversations", "retired_assignments"):
                    db.execute(f"ALTER TABLE {table} RENAME COLUMN bot_id TO identity")
                    db.execute(f"UPDATE {table} SET identity='pool:'||identity")
                db.execute("PRAGMA user_version=7")
            db.execute("COMMIT")
        except sqlite3.Error:
            db.execute("ROLLBACK")
            db.close()
            raise ValueError("conversation store migration failed")
    if db.execute("PRAGMA user_version").fetchone()[0] == 7:
        db.execute("BEGIN IMMEDIATE")
        try:
            if db.execute("PRAGMA user_version").fetchone()[0] == 7:
                migrate_to_v8(db)
                db.execute("PRAGMA user_version=8")
            db.execute("COMMIT")
        except sqlite3.Error:
            db.execute("ROLLBACK")
            db.close()
            raise ValueError("conversation store migration failed")
    expected = {
        "conversations": CONVERSATION_COLUMNS,
        "owner_sources": {"project", "conversation_id", "assignment_generation", "source_message_id", "kind"},
        "qualifications": {"project", "conversation_id", "assignment_generation", "provider_session_id",
                           "provider_turn_id", "kind", "response_message_id"},
        "pending_actions": {"action_id", "project", "conversation_id", "kind", "message_id",
                            "assignment_generation", "completed"},
        "delivery_intents": {"nonce", "project", "conversation_id", "assignment_generation", "revision", "state",
                             "message_id", "claimed_at", "retry_at"},
        "retired_assignments": {"project", "conversation_id", "assignment_generation", "channel_id", "identity",
                                "reason", "retired_at"},
        "retired_leftovers": {"action_id", "project", "assignment_generation", "message_id", "reason"},
        "discoveries": DISCOVERY.COLUMNS | {"conversation_id"},
        "catch_ups": {"project", "conversation_id", "assignment_generation", "marked_at"},
    }
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if any(table not in tables or {row[1] for row in db.execute(f"PRAGMA table_info({table})")} != columns
           for table, columns in expected.items()):
        db.close()
        raise ValueError("conversation store schema is unsupported")
    os.chmod(path, 0o600)
    return db


def migrate_to_v8(db: sqlite3.Connection) -> None:
    """Key every conversation-scoped table by conversation inside the caller's write lock.

    Every existing row belongs to its project's Channel Conversation. A retired
    generation keeps the channel it was retired from; any other row takes the
    channel of its generation, falling back to the project's current channel."""
    def channel_of(conversations: str, retired: str) -> str:
        return f"""COALESCE(
            (SELECT c.channel_id FROM {conversations} c
              WHERE c.project=t.project AND c.assignment_generation=t.assignment_generation),
            (SELECT r.channel_id FROM {retired} r
              WHERE r.project=t.project AND r.assignment_generation=t.assignment_generation),
            (SELECT c.channel_id FROM {conversations} c WHERE c.project=t.project), '')"""
    for table in V8_TABLES:
        db.execute(f"ALTER TABLE {table} RENAME TO {table}_v7")
    for table, definition in V8_TABLES.items():
        db.execute(f"CREATE TABLE {table} ({definition})")
        old = [row[1] for row in db.execute(f"PRAGMA table_info({table}_v7)")]
        conversation = ("t.channel_id" if table in {"conversations", "retired_assignments"}
                        else channel_of("conversations_v7", "retired_assignments_v7"))
        db.execute(f"INSERT INTO {table} ({','.join(old)},conversation_id) "
                   f"SELECT {','.join('t.' + name for name in old)},{conversation} FROM {table}_v7 t")
    for table in V8_TABLES:
        db.execute(f"DROP TABLE {table}_v7")
    db.execute("DROP INDEX active_delivery_intent")
    for table in V8_COLUMN_TABLES:
        db.execute(f"ALTER TABLE {table} ADD COLUMN conversation_id TEXT NOT NULL DEFAULT ''")
        db.execute(f"UPDATE {table} AS t SET conversation_id={channel_of('conversations', 'retired_assignments')}")
    db.execute("""CREATE UNIQUE INDEX active_delivery_intent
        ON delivery_intents(project,conversation_id,assignment_generation) WHERE state IN ('sending','uncertain')""")


def iso(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def stamp(value: datetime) -> str:
    utc = value.astimezone(timezone.utc)
    precision = "seconds" if utc.microsecond == 0 else "milliseconds" if utc.microsecond % 1000 == 0 else "microseconds"
    return utc.isoformat(timespec=precision).replace("+00:00", "Z")


def clock_now() -> datetime:
    clock_file = os.environ.get("CCDM_REMINDER_CLOCK_FILE")
    return iso(Path(clock_file).read_text(encoding="utf-8").strip()) if clock_file else datetime.now(timezone.utc)


def query_events(path: Path, query: str, parameters: tuple = ()) -> list[sqlite3.Row]:
    # The writer creates the database file just before its table, so a reader
    # in that gap has no events yet. Any other database error still surfaces.
    with sqlite3.connect(f"file:{path}?mode=ro", uri=True) as source:
        source.row_factory = sqlite3.Row
        try:
            return source.execute(query, parameters).fetchall()
        except sqlite3.OperationalError as error:
            if str(error) != "no such table: events":
                raise
            return []


def event_rows(state_dir: Path) -> list[sqlite3.Row]:
    path = EVENTS.database_path(state_dir)
    if not path.exists():
        return []
    if not is_private(path):
        raise ValueError("event database permissions are not private")
    return query_events(path, "SELECT commit_order, event_id, payload_json FROM events ORDER BY commit_order")


def usable_assignment(registry: dict, name: str) -> dict | None:
    """Return the project's assignment only when it is complete and unambiguous."""
    assignment = EVENTS.assignment_for(registry, name)
    same_channel = [item for item in registry["projects"].values() if isinstance(item, dict)
                    and str(item.get("channel_id")) == assignment["channel_id"]]
    return assignment if len(same_channel) == 1 else None


def retire_conversation(db: sqlite3.Connection, row: sqlite3.Row, reason: str) -> None:
    """Stop an obsolete assignment and keep only cleanup bound to its own identity.

    The project's Thread Conversations share its assignment and retire with it."""
    project, generation = row["project"], row["assignment_generation"]
    for conversation in db.execute("SELECT * FROM conversations WHERE project=?", (project,)).fetchall():
        db.execute("""INSERT OR IGNORE INTO retired_assignments
            (project,conversation_id,assignment_generation,channel_id,identity,reason,retired_at)
            VALUES (?,?,?,?,?,?,?)""",
                   (project, conversation["conversation_id"], conversation["assignment_generation"],
                    conversation["channel_id"], conversation["identity"], reason, stamp(clock_now())))
        if conversation["reminder_message_id"]:
            db.execute("""INSERT OR IGNORE INTO pending_actions
                (action_id,project,conversation_id,kind,message_id,assignment_generation) VALUES (?,?,?,?,?,?)""",
                ("delete:" + conversation["reminder_message_id"], project, conversation["conversation_id"], "delete",
                 conversation["reminder_message_id"], conversation["assignment_generation"]))
    # A ✅ acknowledgment is not cleanup; never act for the obsolete assignment.
    db.execute("""UPDATE pending_actions SET completed=2
        WHERE project=? AND assignment_generation=? AND kind='ack' AND completed=0""", (project, generation))
    db.execute("DELETE FROM discoveries WHERE project=? AND assignment_generation=?", (project, generation))
    db.execute("DELETE FROM catch_ups WHERE project=? AND assignment_generation=?", (project, generation))
    db.execute("DELETE FROM conversations WHERE project=?", (project,))


def transport_switched(row: sqlite3.Row, assignment: dict) -> bool:
    """Whether only the project's transport changed: pool bot to Router webhook, or back."""
    return (row["channel_id"], row["owner_id"]) == (assignment["channel_id"], assignment["owner_id"]) and \
        row["identity"].split(":", 1)[0] != assignment["identity"].split(":", 1)[0]


# The open conversation a transport switch carries into its new generation.
CARRIED_COLUMNS = ("state", "current_interaction_id", "last_ack_at", "last_ack_message_id", "response_message_id",
                   "response_at", "due_at", "consecutive_reminders", "reconciliation_status", "checkpoint",
                   "last_event_order")


def current_conversation(db: sqlite3.Connection, name: str, assignment: dict) -> sqlite3.Row:
    """Return the row for the current assignment, retiring any other generation first."""
    current = db.execute("SELECT * FROM conversations WHERE project=? AND conversation_id=channel_id",
                         (name,)).fetchone()
    if (current is not None and current["assignment_generation"] == assignment["generation"]
            and transport_switched(current, assignment)):
        # A transport switch waits for assignment-changed, which carries the open
        # conversation into a new generation. Nothing is sent meanwhile: a claim
        # needs the row's identity to match the registry.
        return current
    if current is not None and (current["assignment_generation"], current["channel_id"], current["identity"],
                                current["owner_id"]) != (assignment["generation"], assignment["channel_id"],
                                                         assignment["identity"], assignment["owner_id"]):
        retire_conversation(db, current, "reassigned")
        current = None
    if current is None:
        # Re-registration must receive a new generation; never revive retired timers.
        reused = db.execute("SELECT 1 FROM retired_assignments WHERE project=? AND assignment_generation=?",
                            (name, assignment["generation"])).fetchone()
        db.execute("""INSERT INTO conversations
            (project,conversation_id,channel_id,identity,assignment_generation,owner_id,state,revision,
             cleanup_message_ids,reconciliation_status,checkpoint)
            VALUES (?,?,?,?,?,?,'open-paused',0,'[]',?,0)""",
            (name, assignment["channel_id"], assignment["channel_id"], assignment["identity"],
             assignment["generation"], assignment["owner_id"],
             "blocked-retired-generation" if reused else "suspended-incomplete-discovery"))
        current = db.execute("SELECT * FROM conversations WHERE project=? AND conversation_id=?",
                             (name, assignment["channel_id"])).fetchone()
    return current


def thread_conversation(db: sqlite3.Connection, channel: sqlite3.Row, thread_id: str) -> sqlite3.Row:
    """Return a Thread Conversation's row, tracking it under its project's assignment on first sight.

    Its channel is the project's; it is reminded in the thread itself. It shares
    the project's reconciliation status, which every status change sets project-wide."""
    query = "SELECT * FROM conversations WHERE project=? AND conversation_id=?"
    row = db.execute(query, (channel["project"], thread_id)).fetchone()
    if row is None:
        db.execute("""INSERT INTO conversations
            (project,conversation_id,channel_id,identity,assignment_generation,owner_id,state,revision,
             cleanup_message_ids,reconciliation_status,checkpoint)
            VALUES (?,?,?,?,?,?,'open-paused',0,'[]',?,?)""",
            (channel["project"], thread_id, channel["channel_id"], channel["identity"],
             channel["assignment_generation"], channel["owner_id"], channel["reconciliation_status"],
             channel["checkpoint"]))
        row = db.execute(query, (channel["project"], thread_id)).fetchone()
    return row


def forget_conversation(db: sqlite3.Connection, project: str, conversation: str) -> None:
    """Drop a deleted thread's reminder state. Its messages went with it, so its
    cleanup is abandoned and an unresolved send can never be confirmed."""
    for table in ("conversations", "owner_sources", "qualifications", "discoveries", "catch_ups"):
        db.execute(f"DELETE FROM {table} WHERE project=? AND conversation_id=?", (project, conversation))
    db.execute("UPDATE pending_actions SET completed=2 WHERE project=? AND conversation_id=? AND completed=0",
               (project, conversation))
    if db.execute("""UPDATE delivery_intents SET state='canceled' WHERE project=? AND conversation_id=?
            AND state='uncertain'""", (project, conversation)).rowcount and not db.execute(
            "SELECT 1 FROM delivery_intents WHERE project=? AND state='uncertain'", (project,)).fetchone():
        db.execute("""UPDATE conversations SET reconciliation_status='suspended-restart-reconciliation'
            WHERE project=? AND reconciliation_status='suspended-uncertain-send'""", (project,))


def apply_event(db: sqlite3.Connection, registry: dict, row: sqlite3.Row) -> str:
    return apply_payload(db, registry, EVENTS.validate_event(json.loads(row["payload_json"])), row["commit_order"])


def apply_payload(db: sqlite3.Connection, registry: dict, event: dict, commit_order: int | None) -> str:
    if db.execute("SELECT 1 FROM applied_events WHERE event_id=?", (event["event_id"],)).fetchone():
        return "duplicate"
    status, _ = EVENTS._assignment_result(registry, event)
    if status:
        return status
    if db.execute("SELECT 1 FROM retired_assignments WHERE project=? AND assignment_generation=?",
                  (event["project"], event["assignment_generation"])).fetchone():
        return "stale"
    assignment = usable_assignment(registry, event["project"])
    if assignment is None:
        return "stale"
    current = current_conversation(db, event["project"], assignment)
    if current["reconciliation_status"] in DISCOVERY.ACTIVE or current["reconciliation_status"] == DISCOVERY.RESTART:
        # Left unapplied in the durable event ledger until the history baseline or
        # restart reconciliation commits.
        return "buffered"
    # An event without a conversation belongs to its project's Channel
    # Conversation; one naming a thread, to that Thread Conversation alone.
    conversation = event.get("conversation_id", event["channel_id"])
    kind = event["event_type"]
    if kind in EVENTS.THREAD_LIFECYCLE_EVENTS and not db.execute(
            "SELECT 1 FROM conversations WHERE project=? AND conversation_id=?",
            (event["project"], conversation)).fetchone():
        # A thread with no reminder state has nothing to reset, close or drop.
        db.execute("INSERT INTO applied_events VALUES (?)", (event["event_id"],))
        return "applied"
    if kind == "conversation_deleted":
        forget_conversation(db, event["project"], conversation)
        db.execute("INSERT INTO applied_events VALUES (?)", (event["event_id"],))
        return "applied"
    if conversation != current["conversation_id"]:
        current = thread_conversation(db, current, conversation)
    key = (event["project"], current["conversation_id"], event["assignment_generation"])
    scoped = "project=? AND conversation_id=? AND assignment_generation=?"
    changes = {"checkpoint": current["checkpoint"] if commit_order is None else commit_order,
               "last_event_order": event["event_order"]}
    occurred = event["event_time"]
    duplicate_source = False
    if kind == "close_requested" or (kind == "owner_activity" and event["activity_kind"] != "reaction"):
        source = event["source_message_id"]
        existing_source = db.execute(f"SELECT kind FROM owner_sources WHERE {scoped} AND source_message_id=?",
                                     (*key, source)).fetchone()
        duplicate_source = existing_source is not None
        if not duplicate_source:
            db.execute("""INSERT INTO owner_sources
                (project,conversation_id,assignment_generation,source_message_id,kind) VALUES (?,?,?,?,?)""",
                       (*key, source, kind))
    elif kind == "owner_activity" and event.get("reaction_emoji"):
        # Discord gives a reaction no ID of its own: identify it by the reacted
        # message, the reacting owner, and the emoji, stamped with its time.
        prefix = f"reaction-add:{event['source_message_id']}:{event['actor_id']}:{event['reaction_emoji']}@"
        seen = [iso(row[0][len(prefix):]) for row in db.execute(f"""SELECT source_message_id FROM owner_sources
            WHERE {scoped} AND substr(source_message_id,1,?)=?""", (*key, len(prefix), prefix))]
        duplicate_source = any(abs(iso(occurred) - at) <= REACTION_DUPLICATE_WINDOW for at in seen)
        if not duplicate_source:
            db.execute("""INSERT OR IGNORE INTO owner_sources
                (project,conversation_id,assignment_generation,source_message_id,kind) VALUES (?,?,?,?,?)""",
                       (*key, prefix + occurred, "reaction"))
    stale_owner_event = (kind in {"close_requested", "owner_activity"} and current["last_ack_at"]
                         and iso(occurred) < iso(current["last_ack_at"]))
    if stale_owner_event or duplicate_source:
        pass
    elif kind == "close_requested":
        changes.update(state="closed", due_at=None, current_interaction_id=None,
                       last_ack_at=occurred, last_ack_message_id=event["source_message_id"])
        db.execute("""INSERT OR IGNORE INTO pending_actions
            (action_id,project,conversation_id,kind,message_id,assignment_generation) VALUES (?,?,?,?,?,?)""",
            ("ack:" + event["source_message_id"], event["project"], key[1], "ack",
             event["source_message_id"], event["assignment_generation"]))
    elif kind == "owner_activity":
        if event["activity_kind"] == "message" or event["activity_kind"] == "attachment":
            changes.update(state="open-paused", current_interaction_id=event["source_message_id"],
                           due_at=None, last_ack_at=occurred, last_ack_message_id=event["source_message_id"])
        elif current["state"] != "closed":
            changes.update(state="open-paused", due_at=None,
                           last_ack_at=occurred, last_ack_message_id=event["source_message_id"])
    elif kind in {"input_needed", "turn_completed"} and current["state"] != "closed":
        interaction = event.get("interaction_id")
        ids = [event["message_id"]] if kind == "input_needed" else event["delivered_message_ids"]
        qualification = (*key, event["provider_session_id"], event["provider_turn_id"], kind, ids[-1])
        already_qualified = db.execute(f"""SELECT 1 FROM qualifications WHERE {scoped}
            AND provider_session_id=? AND provider_turn_id=? AND kind=? AND response_message_id=?""",
            qualification).fetchone()
        if interaction == current["current_interaction_id"] and not already_qualified:
            receipts = []
            for message_id in ids:
                # The receiver has already validated the matching receipt. Use its
                # confirmed delivery time from the private event ledger.
                source = EVENTS.database_path(Path(db.execute("PRAGMA database_list").fetchone()[2]).parent)
                with sqlite3.connect(f"file:{source}?mode=ro", uri=True) as events_db:
                    events_db.row_factory = sqlite3.Row
                    receipt = events_db.execute("""SELECT event_time FROM events WHERE event_type='response_delivered'
                        AND project=? AND assignment_generation=? AND provider_session_id=?
                        AND provider_turn_id=? AND interaction_id=? AND message_id=? LIMIT 1""",
                        (event["project"], event["assignment_generation"], event.get("provider_session_id"),
                         event.get("provider_turn_id"), interaction, message_id)).fetchone()
                if receipt:
                    receipts.append(receipt["event_time"])
            # An acknowledgment of earlier progress in the same turn never suppresses
            # its final answer: the qualifying receipt alone must postdate the last
            # acknowledgment, which then arms a fresh hour.
            final_receipt = receipts[-1] if len(receipts) == len(ids) else None
            if final_receipt and (not current["last_ack_at"] or iso(final_receipt) > iso(current["last_ack_at"])):
                signal_time = max([iso(occurred), *map(iso, receipts)])
                # A fresh response starts a new streak, even while already awaiting.
                changes.update(state="awaiting-owner", response_message_id=ids[-1], consecutive_reminders=0,
                               response_at=stamp(signal_time), due_at=stamp(signal_time + reminder_gap(0)))
                db.execute("""INSERT INTO qualifications (project,conversation_id,assignment_generation,
                    provider_session_id,provider_turn_id,kind,response_message_id) VALUES (?,?,?,?,?,?,?)""",
                           qualification)
    elif kind == "conversation_reset":
        # A provider or account switch starts a fresh provider conversation:
        # nothing the old one answered can arm a reminder any more.
        changes.update(state="open-paused", current_interaction_id=None, response_message_id=None,
                       response_at=None, due_at=None)
    elif kind == "conversation_closed":
        # The thread's /close, /park, or operator close/park: only this thread closes.
        changes.update(state="closed", due_at=None, current_interaction_id=None)
    elif kind == "work_resumed" and current["state"] == "awaiting-owner":
        if event.get("interaction_id") == current["current_interaction_id"]:
            changes.update(state="open-paused", due_at=None)
    if ("state" in changes and changes["state"] != "awaiting-owner" and current["reminder_message_id"]):
        recorded_id = current["reminder_message_id"]
        db.execute("""INSERT OR IGNORE INTO pending_actions
            (action_id,project,conversation_id,kind,message_id,assignment_generation) VALUES (?,?,?,?,?,?)""",
            ("delete:" + recorded_id, event["project"], key[1], "delete", recorded_id,
             event["assignment_generation"]))
        cleanup_ids = json.loads(current["cleanup_message_ids"])
        changes.update(reminder_message_id=None, cleanup_message_ids=json.dumps([*cleanup_ids, recorded_id]))
    if "state" in changes and changes["state"] != "awaiting-owner":
        # Any exit from awaiting the owner ends the ignored-reminder streak.
        changes["consecutive_reminders"] = 0
    if "state" in changes or "due_at" in changes:
        changes["revision"] = current["revision"] + 1
        # A fresh arming or acknowledgment replaces any queued catch-up.
        db.execute(f"DELETE FROM catch_ups WHERE {scoped}", key)
    columns = ",".join(f"{column}=?" for column in changes)
    db.execute(f"UPDATE conversations SET {columns} WHERE project=? AND conversation_id=?",
               (*changes.values(), *key[:2]))
    db.execute("INSERT INTO applied_events VALUES (?)", (event["event_id"],))
    return "applied"


def sync(project_root: Path, state_dir: Path) -> dict:
    registry = EVENTS.load_registry(project_root)
    rows = event_rows(state_dir)
    db = connect(state_dir, create=True)
    count = 0
    try:
        db.execute("BEGIN IMMEDIATE")
        # Read again under the store's write lock. assignment-changed issues a
        # generation in the registry inside its own transaction, so a registry
        # read while waiting for the lock can be older than the store, and its
        # old generation would retire the conversation that was just carried over.
        registry = EVENTS.load_registry(project_root)
        projects = registry.get("projects")
        if not isinstance(projects, dict):
            raise ValueError("registry project assignments are invalid")
        for row in db.execute("SELECT * FROM conversations WHERE conversation_id=channel_id").fetchall():
            if row["project"] not in projects:
                retire_conversation(db, row, "deregistered")
        for name in projects:
            try:
                assignment = usable_assignment(registry, name)
            except (KeyError, ValueError):
                assignment = None
            if assignment is None:
                # Ambiguous or missing configuration suspends rather than guesses.
                db.execute("""UPDATE conversations SET reconciliation_status='suspended-assignment'
                    WHERE project=? AND reconciliation_status='ready'""", (name,))
                continue
            current_conversation(db, name, assignment)
        for row in rows:
            if apply_event(db, registry, row) == "applied":
                count += 1
        db.execute("COMMIT")
    except Exception:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise
    finally:
        db.close()
    return {"status": "synced", "applied": count, "delivery_enabled": False}


def assignment_changed(project_root: Path, state_dir: Path, name: str) -> dict:
    """Generation contract for registration workflows that polling cannot fully observe.

    Retire every known generation for the project, then issue a fresh generation in
    the registry so an identical delete/re-add can never revive old timers or events.
    """
    registry_path = project_root / "registry.json"
    db = connect(state_dir, create=True)
    try:
        db.execute("BEGIN IMMEDIATE")
        registry = EVENTS.load_registry(project_root)
        projects = registry.get("projects")
        if not isinstance(projects, dict):
            raise ValueError("registry project assignments are invalid")
        retired = []
        row = db.execute("SELECT * FROM conversations WHERE project=? AND conversation_id=channel_id",
                         (name,)).fetchone()
        if row is not None:
            retire_conversation(db, row, "assignment-changed")
            retired.append(row["assignment_generation"])
        generation = None
        if isinstance(projects.get(name), dict):
            try:
                assignment = EVENTS.assignment_for(registry, name)
            except (KeyError, ValueError):
                assignment = None
            if assignment and assignment["generation"] not in retired:
                db.execute("""INSERT OR IGNORE INTO retired_assignments
                    (project,conversation_id,assignment_generation,channel_id,identity,reason,retired_at)
                    VALUES (?,?,?,?,?,?,?)""",
                           (name, assignment["channel_id"], assignment["generation"], assignment["channel_id"],
                            assignment["identity"], "assignment-changed", stamp(clock_now())))
                retired.append(assignment["generation"])
            generation = "gen-" + uuid.uuid4().hex
            projects[name]["assignment_generation"] = generation
            # Only this field changes, under the registry lock every writer shares.
            _registry_update_module().set_project_fields(registry_path, name, {"assignment_generation": generation})
            try:
                renewed = usable_assignment(registry, name)
            except (KeyError, ValueError):
                renewed = None
            if renewed:
                current_conversation(db, name, renewed)
                if row is not None and transport_switched(row, renewed):
                    # Open conversations survive the switch; only the retired
                    # identity's reminders are cleaned up.
                    db.execute(f"""UPDATE conversations SET {",".join(f"{c}=?" for c in CARRIED_COLUMNS)},
                        revision=? WHERE project=? AND conversation_id=channel_id""",
                               (*(row[c] for c in CARRIED_COLUMNS), row["revision"] + 1, name))
        db.execute("COMMIT")
        return {"status": "changed", "project": name, "retired_generations": retired,
                "assignment_generation": generation}
    except Exception:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise
    finally:
        db.close()


def pending_retired_cleanup(state_dir: Path, name: str) -> list[str]:
    db = connect(state_dir)
    if db is None:
        return []
    try:
        return [row[0] for row in db.execute("""SELECT a.message_id FROM pending_actions a
            JOIN retired_assignments r ON r.project=a.project AND r.assignment_generation=a.assignment_generation
            WHERE a.project=? AND a.kind='delete' AND a.completed=0 ORDER BY a.rowid""", (name,))]
    finally:
        db.close()


def cleanup_retired_now(project_root: Path, state_dir: Path, name: str) -> dict:
    """Delete a retired assignment's recorded reminders at once, with its own bot.

    The worker may be stopped, so the assignment-change workflow performs this
    REST-only cleanup itself. Whatever cannot be deleted with the retired bot is
    reported inaccessible; nothing waits silently for a future worker."""
    if not pending_retired_cleanup(state_dir, name):
        return {"completed": [], "inaccessible": [], "pending": []}
    env = {**os.environ, "CCDM_REMINDER_PROJECT_ROOT": str(project_root), "CCDM_REMINDER_STATE_DIR": str(state_dir)}
    outcome = {}
    try:
        completed = subprocess.run([os.environ.get("CCDM_REMINDER_NODE", "node"),
                                    str(Path(__file__).with_name("conversation-reminder-observer.js")),
                                    "--project-root", str(project_root), "--state-dir", str(state_dir),
                                    "--cleanup-retired-once", "--project", name],
                                   env=env, capture_output=True, text=True, timeout=120,
                                   creationflags=exe.child_console_flags())
        if completed.returncode == 0:
            outcome = json.loads(completed.stdout)
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        outcome = {}
    result = {"completed": outcome.get("completed", []), "inaccessible": outcome.get("inaccessible", []),
              "pending": pending_retired_cleanup(state_dir, name)}
    if result["pending"]:
        result["guidance"] = ("Retired cleanup could not run now. Start the worker, or run recover with the worker "
                              "stopped, to retry it as root; or delete the listed messages in Discord.")
    return result


def provider_prerequisites(project_root: Path) -> dict:
    providers = {}
    for provider, components in PROVIDER_COMPONENTS.items():
        missing = [name for name in components if not (project_root / name).is_file()]
        providers[provider] = {"met": not missing, "missing": missing}
    return {"met": all(row["met"] for row in providers.values()), "providers": providers}


def root_credentials_present() -> bool:
    directory = Path(os.environ.get("ROOT_DISCORD_STATE_DIR") or Path.home() / ".claude" / "channels" / "discord")
    try:
        lines = (directory / ".env").read_text(encoding="utf-8").splitlines()
    except OSError:
        return False
    token = next((line[len("DISCORD_BOT_TOKEN="):].strip().strip("'\"") for line in lines
                  if line.startswith("DISCORD_BOT_TOKEN=")), "")
    return bool(token) and not any(character.isspace() for character in token)


ROOT_PERMISSION_NAMES = {"SendMessages": "Send Messages", "ReadMessageHistory": "Read Message History",
                         "AddReactions": "Add Reactions", "ManageMessages": "Manage Messages",
                         "ManageWebhooks": "Manage Webhooks"}
THREAD_PERMISSION_NAMES = {"CreatePublicThreads": "Create Public Threads",
                           "SendMessagesInThreads": "Send Messages in Threads",
                           "ManageThreads": "Manage Threads", "ViewAuditLog": "View Audit Log"}
# Granted at the guild, not in a channel.
GUILD_PERMISSIONS = {"ViewAuditLog"}


def threads_enabled(registry: dict, router: dict | None) -> bool:
    """Thread Conversations are enabled once the supervisor is installed, configured, or connected."""
    # The installed check comes last: on Windows it asks Task Scheduler.
    return ("thread_session_caps" in registry or bool(((router or {}).get("supervisor") or {}).get("connected"))
            or service_installed("thread-supervisor"))


def router_prerequisites(registry: dict) -> dict:
    """Per router project, what root and the Router still need before delivery, each with its fix."""
    projects = registry.get("projects")
    names = sorted(name for name, project in (projects.items() if isinstance(projects, dict) else [])
                   if isinstance(project, dict))
    if not names:
        return {}
    try:
        completed = subprocess.run([os.environ.get("CCDM_REMINDER_NODE", "node"),
                                    str(Path(__file__).with_name("router.js")), "status", "--json"],
                                   capture_output=True, text=True, timeout=45,
                                   creationflags=exe.child_console_flags())
        router = json.loads(completed.stdout) if completed.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        router = None
    reported = {row.get("project"): row for row in (router or {}).get("projects") or [] if isinstance(row, dict)}
    threads = None  # asked once, and only when a project has a thread permission to report
    result = {}
    for name in names:
        blockers = []
        row = reported.get(name)
        if router is None:
            blockers.append(f"the Router is not reachable; start the Router ({commands.start_router_hint()})")
        if not projects[name].get("webhook_id") or (row is not None and not row.get("webhook")):
            blockers.append("the project's webhook is missing; run "
                            f"{commands.node_script_ref('router.js')} ensure-webhook {name}")
        if router is not None and row is not None:
            missing = row.get("missing_permissions")
            if missing is None:
                blockers.append("the Router is not connected to Discord yet; retry once "
                                f"{commands.node_script_ref('router.js')} status shows the gateway ready")
            for flag in missing or []:
                label = ROOT_PERMISSION_NAMES.get(flag, flag)
                blockers.append(f"root lacks {label} in the project channel; grant root permission {label} in "
                                f"{projects[name].get('channel_id')}")
            missing_in_threads = (row.get("missing_thread_permissions") or []) if missing is not None else []
            if missing_in_threads and threads is None:
                threads = threads_enabled(registry, router)
            for flag in missing_in_threads if threads else []:
                label = THREAD_PERMISSION_NAMES.get(flag, flag)
                blockers.append(f"root lacks {label} in the guild; grant root permission {label} in guild "
                                f"{registry.get('guild_id')}" if flag in GUILD_PERMISSIONS else
                                f"root lacks {label} in the project channel; grant root permission {label} in "
                                f"{projects[name].get('channel_id')}")
        result[name] = {"ready": not blockers, "blockers": blockers}
    return result


def enablement_checks(project_root: Path, state_dir: Path, prepare: bool = True) -> dict:
    """Foreground opt-in checks. Discord permissions are verified per channel by the worker.

    With ``prepare`` false nothing is created or re-permissioned, so a failed
    supervisor preflight leaves an existing installation untouched. With
    ``prepare`` true the state directory is prepared only when no check fails."""
    blockers = []
    prerequisites = provider_prerequisites(project_root)
    if not prerequisites["met"]:
        blockers.append("provider prerequisites are unmet: " + ", ".join(
            f"{provider} missing {', '.join(row['missing'])}"
            for provider, row in prerequisites["providers"].items() if not row["met"]))
    try:
        registry = EVENTS.load_registry(project_root)
    except (OSError, ValueError, json.JSONDecodeError):
        registry = {}
        blockers.append("registry.json is unavailable or invalid")
    owner = bool(registry.get("discord_user_id"))
    if registry and not owner:
        blockers.append("registry.json has no CCDM owner (discord_user_id)")
    if registry and not isinstance(registry.get("projects"), dict):
        blockers.append("registry project assignments are invalid")
    credentials = root_credentials_present()
    if not credentials:
        blockers.append("root Discord credentials are unavailable: set DISCORD_BOT_TOKEN in "
                        "ROOT_DISCORD_STATE_DIR/.env (default ~/.claude/channels/discord/.env)")
    # Validation never mutates: the private state directory is created or
    # re-permissioned only after every other blocker has cleared.
    if prepare and not blockers:
        EVENTS.private_directory(state_dir)
    private = state_dir.is_dir() and is_private(state_dir)
    if not prepare and state_dir.exists() and not private:
        blockers.append(f"the reminder state directory is not private ({fix_hint(state_dir, 'expected mode 0700')})")
    return {"blockers": blockers, "provider_prerequisites": prerequisites, "owner_configured": owner,
            "root_credentials": "present" if credentials else "missing",
            "state_dir_private": private,
            "channel_permissions": "verified per channel by the running worker; see status readiness"}


def preflight(project_root: Path, state_dir: Path) -> dict:
    """Read-only supervisor checks: configuration, adapters, credentials, and an intact store."""
    checks = enablement_checks(project_root, state_dir, prepare=False)
    blockers = list(checks["blockers"])
    try:
        routed = router_prerequisites(EVENTS.load_registry(project_root))
    except (OSError, ValueError, json.JSONDecodeError):
        routed = {}
    blockers += [f"{name}: {blocker}" for name, row in routed.items() for blocker in row["blockers"]]
    current = None
    if not blockers:
        try:
            current = status(state_dir, project_root)
        except (OSError, ValueError, sqlite3.Error, json.JSONDecodeError) as error:
            blockers.append(f"the conversation store cannot be used: {error}")
    return {"status": "blocked" if blockers else "ok", "blockers": blockers, "preflight": checks,
            "disabled": bool(current and current["disabled"]),
            "discovery_requested": bool(current and current["discovery_requested"])}


def readiness_report(project_root: Path, state_dir: Path, db: sqlite3.Connection, conversations: dict,
                     observer_channels: dict, running: bool, disabled: bool, requested: bool) -> dict:
    """Per-project delivery readiness across adapters, observation, history, assignments, and intents."""
    prerequisites = provider_prerequisites(project_root)
    try:
        registry = EVENTS.load_registry(project_root)
    except (OSError, ValueError, json.JSONDecodeError):
        registry = {}
    projects = registry.get("projects")
    report = {}
    routed = router_prerequisites(registry)
    readiness_mod = _readiness_module()
    for name in sorted(projects if isinstance(projects, dict) else {}):
        adapter = readiness_mod.build_readiness(name, project_root, state_dir)
        conversation = conversations.get(name)
        history = conversation["reconciliation_status"] if conversation else "untracked"
        observation = observer_channels.get(name, "awaiting-validation") if running else "worker-not-running"
        uncertain = [r[0] for r in db.execute("""SELECT nonce FROM delivery_intents WHERE project=?
            AND assignment_generation=? AND state IN ('sending','uncertain')""",
            (name, conversation["assignment_generation"]))] if conversation else []
        blockers = []
        if disabled:
            blockers.append("service is disabled; run enable")
        elif not requested:
            blockers.append("reminders are not enabled; run enable")
        if not prerequisites["met"]:
            blockers.append("provider prerequisites are unmet")
        issues = adapter["missing_credentials"] + adapter["assignment_mismatches"] + adapter["unsupported_capabilities"]
        if issues:
            blockers.append("adapter: " + "; ".join(issues))
        if not running:
            blockers.append("foreground worker is not running; start `run` or rerun "
                            f"{commands.installer_ref('reminders')} to {commands.relaunch_service()}")
        elif observation != "ready-observe-only":
            blockers.append("observation: " + observation)
        if not conversation:
            blockers.append("history: untracked; no conversation state exists for this project yet. Clear the "
                            "adapter and assignment blockers, then start the worker (`run`, or rerun "
                            f"{commands.installer_ref('reminders')}) so it records and discovers the "
                            "channel; after a registration change run assignment-changed --project " + name)
        elif history != "ready":
            reason = (conversation.get("discovery") or {}).get("reason")
            blockers.append("history: " + history + (f" ({reason})" if reason else ""))
        if uncertain:
            blockers.append("uncertain delivery: run recover")
        speaker = (adapter["assignment"] or {}).get("bot_id")
        if conversation and speaker and conversation["identity"] != speaker:
            blockers.append("assignment: the project's transport changed; run assignment-changed --project " + name)
        blockers += [f"router: {blocker}" for blocker in routed.get(name, {}).get("blockers", [])]
        report[name] = {
            "provider": adapter["provider"], "adapter": adapter["status"], "observation": observation,
            "history": history, "assignment": adapter["assignment_mismatches"] or "ok",
            "uncertain_delivery": uncertain,
            "pending_cleanup": conversation["cleanup_message_ids"] if conversation else [],
            "catch_up_queued": bool(conversation and conversation["catch_up_queued"]),
            "delivery_ready": not blockers, "blockers": blockers,
            **({"router": routed[name]} if name in routed else {}),
        }
    return {"provider_prerequisites": prerequisites, "projects": report}


def is_disabled(state_dir: Path) -> bool:
    db = connect(state_dir)
    if db is None:
        return False
    try:
        row = db.execute("SELECT value FROM settings WHERE key='disabled'").fetchone()
        return bool(row and row["value"] == "1")
    finally:
        db.close()


def status(state_dir: Path, project_root: Path | None = None, *, include_readiness: bool = True) -> dict:
    lock_path = state_dir / "worker.lock"
    running = False
    if lock_path.exists():
        with lock_path.open("r") as lock:
            if filelock.try_lock(lock):
                filelock.unlock(lock)
            else:
                running = True
    observer_channels = {}
    health_path = state_dir / "observer-health.json"
    if running and health_path.exists():
        if not is_private(health_path):
            raise ValueError("observer health permissions are not private")
        health = json.loads(health_path.read_text(encoding="utf-8"))
        allowed = {"ready-observe-only", "blocked-assignment", "blocked-adapter-capability",
                   "blocked-observation-access", "blocked-assigned-bot-permissions"}
        if health.get("schema_version") != 1 or not isinstance(health.get("channels"), dict) or any(
            not isinstance(name, str) or value not in allowed for name, value in health["channels"].items()
        ):
            raise ValueError("observer health state is unsupported")
        observer_channels = health["channels"]
    db = connect(state_dir)
    if db is None:
        return {"status": "uninitialized", "disabled": False, "worker_running": running,
                "discovery_requested": False,
                "observer_channels": observer_channels, "delivery_enabled": False, "conversations": {}}
    try:
        disabled = db.execute("SELECT value FROM settings WHERE key='disabled'").fetchone()
        if disabled is None:
            raise ValueError("conversation store settings are incomplete")
        def described(row: sqlite3.Row) -> dict:
            if row["state"] not in STATES:
                raise ValueError("conversation store state is invalid")
            key = (row["project"], row["conversation_id"], row["assignment_generation"])
            return {
                "channel_id": row["channel_id"], "identity": row["identity"], "assignment_generation": row["assignment_generation"],
                "state": row["state"], "revision": row["revision"],
                "last_ack_at": row["last_ack_at"], "last_ack_message_id": row["last_ack_message_id"],
                "current_interaction_id": row["current_interaction_id"],
                "response_message_id": row["response_message_id"],
                "response_at": row["response_at"], "due_at": row["due_at"],
                "consecutive_reminders": row["consecutive_reminders"],
                "reminder_message_id": row["reminder_message_id"],
                "cleanup_message_ids": json.loads(row["cleanup_message_ids"]),
                "reconciliation_status": row["reconciliation_status"], "checkpoint": row["checkpoint"],
                "discovery": DISCOVERY.status_for(db, *key),
                "catch_up_queued": db.execute("""SELECT 1 FROM catch_ups WHERE project=? AND conversation_id=?
                    AND assignment_generation=?""", key).fetchone() is not None,
            }

        conversations = {}
        for row in db.execute("SELECT * FROM conversations WHERE conversation_id=channel_id"):
            conversations[row["project"]] = {**described(row), "threads": {}}
        # Each Thread Conversation nests under its project, keyed by thread id.
        for row in db.execute("SELECT * FROM conversations WHERE conversation_id!=channel_id ORDER BY conversation_id"):
            if row["project"] in conversations:
                conversations[row["project"]]["threads"][row["conversation_id"]] = described(row)
        blocked = [name for name, row in conversations.items()
                   if row["reconciliation_status"] == "blocked-retired-generation"]
        unresolved = [dict(row) for row in db.execute("""SELECT nonce,project,state,claimed_at
            FROM delivery_intents WHERE state IN ('sending','uncertain') ORDER BY claimed_at LIMIT 100""")]
        pending = [dict(row) for row in db.execute("""SELECT project,kind,message_id FROM pending_actions
            WHERE completed=0 ORDER BY rowid LIMIT 100""")]
        retired = []
        for row in db.execute("SELECT * FROM retired_assignments ORDER BY retired_at DESC LIMIT 100").fetchall():
            key = (row["project"], row["assignment_generation"])
            actions = db.execute("""SELECT message_id,completed FROM pending_actions
                WHERE project=? AND assignment_generation=? AND kind='delete' ORDER BY rowid""", key).fetchall()
            retired.append({
                "project": row["project"], "assignment_generation": row["assignment_generation"],
                "channel_id": row["channel_id"], "identity": row["identity"],
                "reason": row["reason"], "retired_at": row["retired_at"],
                "cleanup": {
                    "pending": [a["message_id"] for a in actions if a["completed"] == 0],
                    "completed": [a["message_id"] for a in actions if a["completed"] == 1],
                    "inaccessible": [dict(a) for a in db.execute("""SELECT message_id,reason FROM retired_leftovers
                        WHERE project=? AND assignment_generation=? ORDER BY rowid""", key)],
                },
                "unresolved_nonces": [r[0] for r in db.execute("""SELECT nonce FROM delivery_intents
                    WHERE project=? AND assignment_generation=? AND state IN ('sending','uncertain')""", key)],
            })
        requested = db.execute("SELECT value FROM settings WHERE key='discovery_requested'").fetchone()
        requested = bool(requested and requested["value"] == "1")
        gate = db.execute("SELECT value FROM settings WHERE key='catch_up_next_at'").fetchone()
        readiness = (readiness_report(project_root, state_dir, db, conversations, observer_channels, running,
                                      disabled["value"] == "1", requested)
                     if project_root and include_readiness else None)
        prerequisites_met = (readiness["provider_prerequisites"]["met"] if readiness is not None
                             else (provider_prerequisites(project_root)["met"] if project_root else False))
        return {"status": "ok", "disabled": disabled["value"] == "1", "worker_running": running,
                "discovery_requested": requested,
                "observer_channels": observer_channels,
                "delivery_enabled": bool(disabled["value"] != "1" and requested and prerequisites_met),
                "readiness": readiness, "catch_up_next_at": gate[0] if gate else None,
                "conversations": conversations, "unresolved_intents": unresolved,
                "pending_actions": pending, "retired_assignments": retired,
                "assignment_guidance": ("Blocked projects reuse a retired assignment generation. After confirming "
                                        f"the registration, run {commands.reminders_ref()} "
                                        "assignment-changed --project " + ", ".join(sorted(blocked)) + "."
                                        if blocked else None),
                "recovery_guidance": ("Run recover after restoring root's channel access. Recovery identifies a lost "
                                      "reminder only by replaying its nonce inside Discord's duplicate-check window; "
                                      "it never adopts or deletes a bot emoji found in history. If recover lists "
                                      "unbound candidates, delete a stray reminder in Discord and run recover again, "
                                      "or run assignment-changed --project <project> to retire the intent. Do not "
                                      "resend or reset state. Observation/history gaps remain a separate delivery gate."
                                      if unresolved else "No unresolved delivery intents."),
                "retired_cleanup_guidance": ("Messages under retired_assignments[].cleanup.inaccessible could not be "
                                             "deleted by root (it needs Manage Messages in that channel). CCDM never "
                                             "widens permissions; delete them manually in Discord."
                                             if any(row["cleanup"]["inaccessible"] for row in retired) else None)}
    finally:
        db.close()


def set_disabled(project_root: Path, state_dir: Path) -> dict:
    """Stop sends without deleting closures, history, or delivery state."""
    db = connect(state_dir, create=True)
    db.execute("BEGIN IMMEDIATE")
    db.execute("INSERT OR REPLACE INTO settings VALUES ('disabled','1')")
    db.execute("COMMIT")
    db.close()
    return status(state_dir, project_root)


def set_enabled(project_root: Path, state_dir: Path) -> dict:
    """Manual foreground opt-in: check prerequisites, request discovery, and reconcile first."""
    checks = enablement_checks(project_root, state_dir)
    if checks["blockers"]:
        return {"status": "blocked", "reason": "; ".join(checks["blockers"]), "preflight": checks}
    db = connect(state_dir, create=True)
    try:
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT OR REPLACE INTO settings VALUES ('disabled','0')")
        db.execute("INSERT OR REPLACE INTO settings VALUES ('discovery_requested','1')")
        # Observations may have been missed while disabled; nothing sends before reconciliation.
        db.execute("""UPDATE conversations SET reconciliation_status='suspended-restart-reconciliation'
            WHERE reconciliation_status='ready'""")
        db.execute("COMMIT")
    finally:
        db.close()
    return {**status(state_dir, project_root), "preflight": checks}


def request_discovery(project_root: Path, state_dir: Path) -> dict:
    """Persist the operator's discovery request; the foreground worker performs bounded passes."""
    db = connect(state_dir, create=True)
    db.execute("BEGIN IMMEDIATE")
    db.execute("INSERT OR REPLACE INTO settings VALUES ('discovery_requested','1')")
    db.execute("COMMIT")
    db.close()
    return status(state_dir, project_root)


def observation_gap(state_dir: Path) -> dict:
    """A Gateway disconnect or reconnect may have missed events: reconcile before any send."""
    db = connect(state_dir)
    if db is None:
        return {"status": "uninitialized"}
    try:
        db.execute("BEGIN IMMEDIATE")
        for row in db.execute("SELECT project,assignment_generation FROM conversations "
                              "WHERE reconciliation_status='reconciling'").fetchall():
            db.execute("DELETE FROM discoveries WHERE project=? AND assignment_generation=?", tuple(row))
        changed = db.execute("""UPDATE conversations SET reconciliation_status='suspended-restart-reconciliation'
            WHERE reconciliation_status IN ('ready','reconciling')""").rowcount
        db.execute("COMMIT")
        return {"status": "reconciling", "channels": changed}
    finally:
        db.close()


def discovery_next(project_root: Path, state_dir: Path) -> dict:
    sync(project_root, state_dir)
    registry = EVENTS.load_registry(project_root)
    usable = {}
    for name in registry.get("projects") or {}:
        try:
            usable[name] = usable_assignment(registry, name)
        except (KeyError, ValueError):
            usable[name] = None
    db = connect(state_dir, create=True)
    try:
        db.execute("BEGIN IMMEDIATE")
        guild = registry.get("guild_id")
        request = DISCOVERY.next_request(db, usable, clock_now(), str(guild) if guild else None)
        db.execute("COMMIT")
        return {"request": request}
    except Exception:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise
    finally:
        db.close()


def supervisor_closed_threads(project: str) -> set[str]:
    """The project's threads the Thread Supervisor has closed, read from its private store.

    Without a readable store nothing is known closed."""
    override = os.environ.get("CCDM_THREAD_SUPERVISOR_STATE_DIR")
    state_dir = Path(override).expanduser() if override else state_root() / "thread-supervisor"
    path = state_dir / "threads.sqlite3"
    if not path.is_file():
        return set()
    try:
        source = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2)
        try:
            return {row[0] for row in source.execute(
                "SELECT thread_id FROM threads WHERE project=? AND state='closed'", (project,))}
        finally:
            source.close()
    except sqlite3.Error:
        return set()


def discovery_result(project_root: Path, state_dir: Path, payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("discovery result payload is invalid")
    registry = EVENTS.load_registry(project_root)
    rows = event_rows(state_dir)
    project, generation = payload.get("project"), payload.get("assignment_generation")
    adapter_interactions = {row["interaction_id"] for row in rows_matching(state_dir, project, generation,
        "event_type IN ('response_delivered','turn_completed','input_needed','work_resumed')")}

    def reaction_times(message_id: str) -> list[str]:
        return [row["event_time"] for row in rows_matching(state_dir, project, generation,
                "event_type='owner_activity' AND activity_kind='reaction'")
                if row["source_message_id"] == message_id]

    db = connect(state_dir)
    try:
        db.execute("BEGIN IMMEDIATE")
        recorded = {r[0] for r in db.execute(
            "SELECT message_id FROM delivery_intents WHERE state='sent' AND message_id IS NOT NULL")}
        now = clock_now()
        closed = {r[0] for r in db.execute("""SELECT conversation_id FROM conversations WHERE project=?
            AND conversation_id!=channel_id AND state='closed'""", (project,))} | supervisor_closed_threads(project)
        outcome = DISCOVERY.record_result(db, payload, now, recorded, adapter_interactions, reaction_times, closed)
        if outcome == "committed":
            # Reconcile forward: newer durable events win over the historical baseline.
            for row in rows:
                apply_event(db, registry, row)
        elif outcome == "reconciled":
            reconcile_restart(db, registry, rows, project, generation, now, reaction_times)
        if outcome in {"committed", "reconciled"}:
            mark_catch_up(db, project, generation, now)
        db.execute("COMMIT")
        return {"status": outcome}
    except Exception:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise
    finally:
        db.close()


def reconcile_restart(db: sqlite3.Connection, registry: dict, rows: list[sqlite3.Row], project: str,
                      generation: str, now: datetime, reaction_times) -> None:
    """Merge a restart scan onto persisted state, then release the channel for sends.

    Missed owner messages, /close, and management commands apply at their Discord
    times through the live state machine, followed by durable provider replay.
    History never arms a reminder by itself. Owner reactions that cannot be dated
    after the current response pause conservatively.
    """
    found = db.execute("SELECT summary_json FROM discoveries WHERE project=? AND assignment_generation=?",
                       (project, generation)).fetchone()
    summary = json.loads(found["summary_json"])
    channel = "SELECT * FROM conversations WHERE project=? AND conversation_id=channel_id"
    row = db.execute(channel, (project,)).fetchone()
    db.execute("UPDATE conversations SET reconciliation_status='ready' WHERE project=?", (project,))
    missed = {}
    for ref, kind in ((summary["normal"], "message"), (summary["close"], "close"),
                      (summary["reply"], "management-command")):
        if ref and (kind != "management-command" or ref["kind"] == "owner-command"):
            missed.setdefault(ref["id"], (ref, kind))
    applied = 0
    for ref, kind in sorted(missed.values(), key=lambda item: (iso(item[0]["at"]), len(item[0]["id"]), item[0]["id"])):
        event = {"schema_version": 1, "event_id": f"history:{generation}:{ref['id']}", "project": project,
                 "channel_id": row["channel_id"], "bot_id": event_speaker(row["identity"]),
                 "assignment_generation": generation,
                 "provider": "ccdm-root", "event_time": ref["at"], "event_order": f"{ref['at']}:history:{ref['id']}",
                 "adapter_instance_id": "restart-reconciliation", "actor_id": row["owner_id"],
                 "source_message_id": ref["id"]}
        if kind == "close":
            event.update(event_type="close_requested", command="/close")
        else:
            event.update(event_type="owner_activity", activity_kind=kind)
        before = db.execute(channel, (project,)).fetchone()["revision"]
        apply_payload(db, registry, EVENTS.validate_event(event), None)
        after = db.execute(channel, (project,)).fetchone()
        applied += after["revision"] != before or after["last_ack_message_id"] == ref["id"] != row["last_ack_message_id"]
    for event_row in rows:
        apply_event(db, registry, event_row)
    basis = "missed-owner-activity" if applied else "no-missed-activity"
    current = db.execute(channel, (project,)).fetchone()
    seen = {r[0] for r in db.execute("""SELECT source_message_id FROM owner_sources
        WHERE project=? AND assignment_generation=?""", (project, generation))}
    if current["state"] == "awaiting-owner" and current["response_at"]:
        answered = iso(current["response_at"])
        pause = "reaction-ordering-unresolved" if summary["reaction_unresolved"] else None
        for item in summary["reacted"]:
            if pause:
                break
            if iso(item["at"]) >= answered:
                pause = "owner-reaction-after-answer"
            elif "reaction:" + item["id"] not in seen and not reaction_times(item["id"]):
                # Membership cannot date a reaction on an earlier message.
                pause = "reaction-ordering-unresolved"
        if pause:
            source = next((item["id"] for item in summary["reacted"]), current["response_message_id"])
            apply_payload(db, registry, EVENTS.validate_event({
                "schema_version": 1, "event_id": f"history-reaction:{generation}:{uuid.uuid4().hex}",
                "event_type": "owner_activity", "project": project, "channel_id": row["channel_id"],
                "bot_id": event_speaker(row["identity"]), "assignment_generation": generation,
                "provider": "ccdm-root",
                "event_time": stamp(now), "event_order": f"{stamp(now)}:history-reaction",
                "adapter_instance_id": "restart-reconciliation", "actor_id": row["owner_id"],
                "source_message_id": source, "activity_kind": "reaction"}), None)
            basis = pause
    DISCOVERY.mark_reactions_seen(db, project, current["conversation_id"], generation, summary["reacted"])
    db.execute("UPDATE discoveries SET basis=? WHERE project=? AND assignment_generation=?",
               (basis, project, generation))


def mark_catch_up(db: sqlite3.Connection, project: str, generation: str, now: datetime) -> None:
    """Queue one catch-up for a channel released while already overdue."""
    row = db.execute("SELECT * FROM conversations WHERE project=? AND conversation_id=channel_id",
                     (project,)).fetchone()
    if (row and row["assignment_generation"] == generation and row["reconciliation_status"] == "ready" and
            row["state"] == "awaiting-owner" and row["due_at"] and iso(row["due_at"]) <= now):
        db.execute("""INSERT OR IGNORE INTO catch_ups (project,conversation_id,assignment_generation,marked_at)
            VALUES (?,?,?,?)""", (project, row["conversation_id"], generation, stamp(now)))


def rows_matching(state_dir: Path, project: str, generation: str, condition: str) -> list[sqlite3.Row]:
    path = EVENTS.database_path(state_dir)
    if not path.exists():
        return []
    return query_events(path, f"""SELECT interaction_id,source_message_id,event_time FROM events
        WHERE project=? AND assignment_generation=? AND {condition}""", (project, generation))


def pending_actions(state_dir: Path) -> dict:
    db = connect(state_dir)
    if db is None:
        return {"actions": []}
    try:
        # `target_id` is where the message lives: the conversation's thread, or its channel.
        rows = db.execute("""SELECT a.action_id,a.project,a.kind,a.message_id,a.assignment_generation,
                COALESCE(c.channel_id,r.channel_id) AS channel_id, a.conversation_id AS target_id,
                COALESCE(c.identity,r.identity) AS identity, r.project IS NOT NULL AS retired
            FROM pending_actions a
            LEFT JOIN conversations c ON c.project=a.project AND c.assignment_generation=a.assignment_generation
              AND c.conversation_id=a.conversation_id
            LEFT JOIN retired_assignments r ON r.project=a.project AND r.assignment_generation=a.assignment_generation
              AND r.conversation_id=a.conversation_id
            WHERE a.completed=0 AND (c.project IS NOT NULL OR r.project IS NOT NULL)
            ORDER BY a.rowid LIMIT 100""").fetchall()
        return {"actions": [{**dict(row), "bot_id": pool_bot_id(row["identity"]), "retired": bool(row["retired"])}
                            for row in rows]}
    finally:
        db.close()


def uncertain_intents(state_dir: Path) -> dict:
    db = connect(state_dir)
    if db is None:
        return {"intents": []}
    try:
        rows = db.execute("""SELECT i.nonce,i.project,i.assignment_generation,i.claimed_at,
            c.channel_id,i.conversation_id AS target_id,c.identity FROM delivery_intents i JOIN conversations c
              ON c.project=i.project AND c.assignment_generation=i.assignment_generation
              AND c.conversation_id=i.conversation_id
            WHERE i.state='uncertain' ORDER BY i.claimed_at LIMIT 100""").fetchall()
        intents = []
        for row in rows:
            # Already recorded reminders can never be the lost send's identity.
            recorded = [r[0] for r in db.execute("""SELECT message_id FROM delivery_intents
                WHERE project=? AND state='sent' AND message_id IS NOT NULL""", (row["project"],))]
            intents.append({**dict(row), "bot_id": pool_bot_id(row["identity"]), "recorded_message_ids": recorded})
        return {"intents": intents}
    finally:
        db.close()


def complete_action(state_dir: Path, action_id: str) -> dict:
    db = connect(state_dir)
    if db is None:
        raise ValueError("conversation store is not initialized")
    try:
        db.execute("BEGIN IMMEDIATE")
        action = db.execute("SELECT * FROM pending_actions WHERE action_id=?", (action_id,)).fetchone()
        if action is None:
            raise ValueError("pending action does not exist")
        db.execute("UPDATE pending_actions SET completed=1 WHERE action_id=?", (action_id,))
        if action["kind"] == "delete":
            conversation = (action["project"], action["conversation_id"])
            current = db.execute("SELECT cleanup_message_ids FROM conversations WHERE project=? AND conversation_id=?",
                                 conversation).fetchone()
            if current:
                remaining = [value for value in json.loads(current["cleanup_message_ids"]) if value != action["message_id"]]
                db.execute("UPDATE conversations SET cleanup_message_ids=? WHERE project=? AND conversation_id=?",
                           (json.dumps(remaining), *conversation))
        db.execute("COMMIT")
        return {"status": "complete"}
    finally:
        db.close()


SUSPENSIONS = {"suspended-assignment", "suspended-adapter-capability", "suspended-observation-access",
               "suspended-delivery-access"}


def suspend_assignment(state_dir: Path, project: str, generation: str, reason: str) -> dict:
    """Durably stop delivery for one assignment after lost access or capability."""
    if reason not in SUSPENSIONS:
        raise ValueError("unsupported suspension reason")
    db = connect(state_dir)
    if db is None:
        return {"status": "uninitialized"}
    try:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""UPDATE conversations SET reconciliation_status=?
            WHERE project=? AND assignment_generation=?
              AND reconciliation_status IN ('ready','suspended-restart-reconciliation','reconciling')""",
                   (reason, project, generation))
        db.execute("COMMIT")
        return {"status": "suspended"}
    finally:
        db.close()


def resume_assignment(state_dir: Path, project: str, generation: str) -> dict:
    """Return a revalidated assignment to restart reconciliation before any send."""
    db = connect(state_dir)
    if db is None:
        return {"status": "uninitialized"}
    try:
        db.execute("BEGIN IMMEDIATE")
        changed = db.execute(f"""UPDATE conversations SET reconciliation_status='{DISCOVERY.RESTART}'
            WHERE project=? AND assignment_generation=?
              AND reconciliation_status IN ({",".join("?" * len(SUSPENSIONS))})""",
                             (project, generation, *sorted(SUSPENSIONS))).rowcount
        db.execute("COMMIT")
        return {"status": "reconciling" if changed else "unchanged"}
    finally:
        db.close()


def record_leftover(state_dir: Path, action_id: str, reason: str) -> dict:
    """Report retired cleanup that cannot be done with the retired bot's own credentials."""
    db = connect(state_dir)
    if db is None:
        raise ValueError("conversation store is not initialized")
    try:
        db.execute("BEGIN IMMEDIATE")
        action = db.execute("""SELECT a.* FROM pending_actions a JOIN retired_assignments r
            ON r.project=a.project AND r.assignment_generation=a.assignment_generation
            WHERE a.action_id=? AND a.completed=0""", (action_id,)).fetchone()
        if action is None:
            raise ValueError("pending retired cleanup does not exist")
        db.execute("UPDATE pending_actions SET completed=2 WHERE action_id=?", (action_id,))
        db.execute("INSERT OR REPLACE INTO retired_leftovers VALUES (?,?,?,?,?)",
                   (action_id, action["project"], action["assignment_generation"], action["message_id"], reason))
        db.execute("COMMIT")
        return {"status": "inaccessible"}
    finally:
        db.close()


def claim_due(project_root: Path, state_dir: Path) -> dict:
    # Apply committed observations before inspecting a due row. The transaction
    # then binds the intent to the exact assignment and conversation revision.
    sync(project_root, state_dir)
    registry = EVENTS.load_registry(project_root)
    db = connect(state_dir)
    try:
        db.execute("BEGIN IMMEDIATE")
        if (db.execute("SELECT value FROM settings WHERE key='disabled'").fetchone()[0] == "1" or
                not provider_prerequisites(project_root)["met"]):
            db.execute("COMMIT")
            return {"claim": None}
        now = clock_now()
        for row in db.execute("SELECT * FROM conversations ORDER BY project").fetchall():
            if row["state"] != "awaiting-owner" or row["reconciliation_status"] != "ready":
                continue
            if not row["due_at"] or iso(row["due_at"]) > now or json.loads(row["cleanup_message_ids"]):
                continue
            key = (row["project"], row["conversation_id"], row["assignment_generation"])
            if db.execute("""SELECT 1 FROM delivery_intents WHERE project=? AND conversation_id=?
                    AND assignment_generation=? AND state IN ('sending','uncertain')""", key).fetchone():
                continue
            previous = db.execute("""SELECT retry_at FROM delivery_intents WHERE project=? AND conversation_id=?
                AND assignment_generation=? AND state='failed'
                ORDER BY rowid DESC LIMIT 1""", key).fetchone()
            if previous and previous["retry_at"] and iso(previous["retry_at"]) > now:
                continue
            try:
                assignment = EVENTS.assignment_for(registry, row["project"])
            except (KeyError, ValueError):
                continue
            if (assignment["generation"] != row["assignment_generation"] or
                    assignment["channel_id"] != row["channel_id"] or assignment["identity"] != row["identity"]):
                continue
            if row["conversation_id"] != row["channel_id"] or db.execute(
                    "SELECT 1 FROM catch_ups WHERE project=? AND conversation_id=? AND assignment_generation=?",
                    key).fetchone():
                # Initial and catch-up sends share one durable global spacing gate,
                # so neither a restart nor a second channel can bypass it. Every
                # thread reminder passes it too, so many threads never send at once.
                gate = db.execute("SELECT value FROM settings WHERE key='catch_up_next_at'").fetchone()
                if gate and iso(gate[0]) > now:
                    continue
                db.execute("INSERT OR REPLACE INTO settings VALUES ('catch_up_next_at',?)",
                           (stamp(now + CATCH_UP_SPACING),))
            nonce = uuid.uuid4().hex[:24]
            db.execute("""INSERT INTO delivery_intents
                (nonce,project,conversation_id,assignment_generation,revision,state,claimed_at)
                VALUES (?,?,?,?,?,'sending',?)""",
                (nonce, row["project"], row["conversation_id"], row["assignment_generation"], row["revision"],
                 stamp(now)))
            db.execute("COMMIT")
            return {"claim": {"nonce": nonce, "project": row["project"],
                              "channel_id": row["channel_id"],
                              # Where it posts: the conversation's thread, or its channel.
                              "target_id": row["conversation_id"],
                              "assignment_generation": row["assignment_generation"]}}
        db.execute("COMMIT")
        return {"claim": None}
    finally:
        db.close()


def validate_claim(project_root: Path, state_dir: Path, nonce: str) -> dict:
    sync(project_root, state_dir)
    registry = EVENTS.load_registry(project_root)
    db = connect(state_dir)
    try:
        db.execute("BEGIN IMMEDIATE")
        intent = db.execute("SELECT * FROM delivery_intents WHERE nonce=?", (nonce,)).fetchone()
        row = db.execute("SELECT * FROM conversations WHERE project=? AND conversation_id=?",
                         (intent["project"], intent["conversation_id"])).fetchone() if intent else None
        disabled = db.execute("SELECT value FROM settings WHERE key='disabled'").fetchone()[0] == "1"
        valid = bool(intent and intent["state"] == "sending" and row and not disabled and
                     row["state"] == "awaiting-owner" and row["reconciliation_status"] == "ready" and
                     row["assignment_generation"] == intent["assignment_generation"] and
                     row["revision"] == intent["revision"] and row["due_at"] and
                     iso(row["due_at"]) <= clock_now() and not json.loads(row["cleanup_message_ids"]))
        if valid:
            try:
                assignment = EVENTS.assignment_for(registry, intent["project"])
                valid = (assignment["generation"] == intent["assignment_generation"] and
                         assignment["channel_id"] == row["channel_id"] and
                         assignment["identity"] == row["identity"])
            except (KeyError, ValueError):
                valid = False
        if not valid and intent and intent["state"] == "sending":
            db.execute("UPDATE delivery_intents SET state='canceled' WHERE nonce=?", (nonce,))
        db.execute("COMMIT")
        return {"valid": valid}
    finally:
        db.close()


def record_result(project_root: Path, state_dir: Path, nonce: str, outcome: str,
                  message_id: str | None, sent_at: str | None, retry_after: float | None) -> dict:
    sync(project_root, state_dir)
    db = connect(state_dir)
    try:
        db.execute("BEGIN IMMEDIATE")
        intent = db.execute("SELECT * FROM delivery_intents WHERE nonce=?", (nonce,)).fetchone()
        if intent is None or intent["state"] not in {"sending", "uncertain"}:
            raise ValueError("delivery intent is not active")
        if intent["state"] == "uncertain" and outcome not in {"sent", "absent"}:
            raise ValueError("uncertain delivery requires identity-verifiable confirmation")
        if outcome == "absent" and intent["state"] != "uncertain":
            raise ValueError("only an uncertain delivery can be proven absent")
        conversation = (intent["project"], intent["conversation_id"])
        row = db.execute("SELECT * FROM conversations WHERE project=? AND conversation_id=?", conversation).fetchone()
        if outcome == "absent":
            # History covering the whole claim window shows no reminder from the
            # root: nothing was created, so reconcile and allow a new send.
            db.execute("UPDATE delivery_intents SET state='failed', retry_at=NULL WHERE nonce=?", (nonce,))
            if (row and row["assignment_generation"] == intent["assignment_generation"] and
                    row["reconciliation_status"] == "suspended-uncertain-send"):
                db.execute("""UPDATE conversations SET reconciliation_status='suspended-restart-reconciliation'
                    WHERE project=?""", (intent["project"],))
        elif outcome == "sent":
            if not message_id or not sent_at:
                raise ValueError("successful delivery requires a message identity and timestamp")
            delivery_time = iso(sent_at)
            db.execute("UPDATE delivery_intents SET state='sent', message_id=? WHERE nonce=?", (message_id, nonce))
            db.execute("DELETE FROM catch_ups WHERE project=? AND conversation_id=? AND assignment_generation=?",
                       (*conversation, intent["assignment_generation"]))
            if row and row["assignment_generation"] == intent["assignment_generation"]:
                eligible_recovery = (intent["state"] == "uncertain" and
                                     row["reconciliation_status"] == "suspended-uncertain-send")
                canceled = (row["revision"] != intent["revision"] or row["state"] != "awaiting-owner" or
                            row["reconciliation_status"] != "ready" and not eligible_recovery)
                old_id = row["reminder_message_id"]
                to_delete = [message_id] if canceled else ([old_id] if old_id else [])
                cleanup = json.loads(row["cleanup_message_ids"])
                for old in to_delete:
                    db.execute("""INSERT OR IGNORE INTO pending_actions
                        (action_id,project,conversation_id,kind,message_id,assignment_generation)
                        VALUES (?,?,?,?,?,?)""",
                        ("delete:" + old, intent["project"], intent["conversation_id"], "delete", old,
                         intent["assignment_generation"]))
                    if old not in cleanup:
                        cleanup.append(old)
                if canceled:
                    db.execute("UPDATE conversations SET cleanup_message_ids=? WHERE project=? AND conversation_id=?",
                               (json.dumps(cleanup), *conversation))
                else:
                    # The next gap starts from the actual send and grows with the streak.
                    sent = row["consecutive_reminders"] + 1
                    db.execute("""UPDATE conversations SET reminder_message_id=?, cleanup_message_ids=?,
                        due_at=?, consecutive_reminders=?, revision=revision+1 WHERE project=? AND conversation_id=?""",
                        (message_id, json.dumps(cleanup), stamp(delivery_time + reminder_gap(sent)), sent,
                         *conversation))
                if intent["state"] == "uncertain" and row["reconciliation_status"] == "suspended-uncertain-send":
                    db.execute("""UPDATE conversations SET reconciliation_status='suspended-restart-reconciliation'
                        WHERE project=?""", (intent["project"],))
            else:
                # The assignment changed while the request was in flight. Remove the
                # late reminder only through the retired assignment's own identity.
                db.execute("""INSERT OR IGNORE INTO pending_actions
                    (action_id,project,conversation_id,kind,message_id,assignment_generation) VALUES (?,?,?,?,?,?)""",
                    ("delete:" + message_id, intent["project"], intent["conversation_id"], "delete", message_id,
                     intent["assignment_generation"]))
            # The exclusion list includes every delivered reminder identity, even
            # after deletion, so a late reaction never reaches a coding agent.
            ids = [r[0] for r in db.execute("SELECT message_id FROM delivery_intents WHERE state='sent' AND message_id IS NOT NULL")]
            exclusion = state_dir / "recorded-reminder-message-ids.json"
            temporary = state_dir / f"recorded-reminder-message-ids.{os.getpid()}.tmp"
            temporary.write_text(json.dumps({"schema_version": 1, "message_ids": ids}), encoding="utf-8")
            os.chmod(temporary, 0o600)
            os.replace(temporary, exclusion)
        else:
            if outcome not in {"failed", "access", "uncertain"}:
                raise ValueError("invalid delivery result")
            retry_at = None
            if outcome == "failed":
                failures = db.execute("""SELECT COUNT(*) FROM delivery_intents
                    WHERE project=? AND conversation_id=? AND assignment_generation=? AND state='failed'""",
                    (*conversation, intent["assignment_generation"])).fetchone()[0]
                delay = max(min(300, 5 * (2 ** min(failures, 6))), retry_after or 0)
                retry_at = stamp(clock_now() + timedelta(seconds=delay))
                if retry_after and db.execute("""SELECT 1 FROM catch_ups WHERE project=? AND conversation_id=?
                        AND assignment_generation=?""", (*conversation, intent["assignment_generation"])).fetchone():
                    # Discord's rate limit takes precedence over catch-up spacing.
                    gate = db.execute("SELECT value FROM settings WHERE key='catch_up_next_at'").fetchone()
                    limited = clock_now() + timedelta(seconds=retry_after)
                    if not gate or iso(gate[0]) < limited:
                        db.execute("INSERT OR REPLACE INTO settings VALUES ('catch_up_next_at',?)", (stamp(limited),))
            db.execute("UPDATE delivery_intents SET state=?, retry_at=? WHERE nonce=?",
                       (outcome, retry_at, nonce))
            if row and row["assignment_generation"] == intent["assignment_generation"] and outcome != "failed":
                db.execute("UPDATE conversations SET reconciliation_status=? WHERE project=?",
                           ("suspended-uncertain-send" if outcome == "uncertain" else "suspended-delivery-access",
                            intent["project"]))
        db.execute("COMMIT")
        return {"status": outcome}
    except Exception:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise
    finally:
        db.close()


def suspend_interrupted_sends(state_dir: Path) -> None:
    db = connect(state_dir, create=True)
    try:
        db.execute("BEGIN IMMEDIATE")
        started = db.execute("SELECT value FROM settings WHERE key='worker_started'").fetchone()
        if started:
            # Observations may have been missed while no worker ran. Access and
            # assignment suspensions are revalidated by the new observer.
            db.execute("""UPDATE conversations SET reconciliation_status='suspended-restart-reconciliation'
                WHERE reconciliation_status IN ('ready','suspended-assignment','suspended-adapter-capability',
                                                'suspended-observation-access','suspended-delivery-access')""")
        db.execute("INSERT OR REPLACE INTO settings VALUES ('worker_started','1')")
        for intent in db.execute("SELECT * FROM delivery_intents WHERE state='sending'").fetchall():
            db.execute("UPDATE delivery_intents SET state='uncertain' WHERE nonce=?", (intent["nonce"],))
            db.execute("""UPDATE conversations SET reconciliation_status='suspended-uncertain-send'
                WHERE project=? AND assignment_generation=?""",
                (intent["project"], intent["assignment_generation"]))
        db.execute("COMMIT")
    finally:
        db.close()


OBSERVER_STOP_SECONDS = 15


def start_observer(observer_args: list, observer_env: dict) -> subprocess.Popen:
    """Start the Node observer holding its stdin, which is how it is asked to stop."""
    return subprocess.Popen([*observer_args, "--stop-on-stdin-end"], env=observer_env, stdin=subprocess.PIPE,
                            creationflags=exe.child_console_flags())


def stop_observer(observer: subprocess.Popen, wait_seconds: float = OBSERVER_STOP_SECONDS) -> int:
    """Ask the observer to stop by closing its stdin; force it only if it stays.

    The observer finishes an in-flight request (bounded by its 10-second Discord
    timeout) before exiting. Closing stdin is the one request that works on
    every OS: ``terminate()`` is a hard kill on Windows."""
    try:
        if observer.stdin is not None:
            observer.stdin.close()
    except OSError:
        pass
    try:
        return observer.wait(timeout=wait_seconds)
    except subprocess.TimeoutExpired:
        observer.terminate()
    try:
        return observer.wait(timeout=wait_seconds)
    except subprocess.TimeoutExpired:
        observer.kill()
        return observer.wait()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("sync", "status", "preflight", "disable", "enable", "run", "recover",
                                            "actions", "done", "leftover", "intents", "claim", "validate",
                                            "result", "assignment-changed", "suspend", "resume", "discover",
                                            "discovery-next", "discovery-result", "observation-gap"))
    parser.add_argument("--project-root", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--state-dir", type=Path, default=EVENTS.default_state_dir())
    parser.add_argument("--action-id")
    parser.add_argument("--nonce")
    parser.add_argument("--outcome", choices=("sent", "failed", "access", "uncertain", "absent"))
    parser.add_argument("--message-id")
    parser.add_argument("--sent-at")
    parser.add_argument("--retry-after", type=float)
    parser.add_argument("--reason")
    parser.add_argument("--project")
    parser.add_argument("--generation")
    parser.add_argument("--payload")
    parser.add_argument("--no-readiness", action="store_true")
    args = parser.parse_args()
    try:
        if args.command == "status":
            result = status(args.state_dir, args.project_root, include_readiness=not args.no_readiness)
        elif args.command == "preflight":
            result = preflight(args.project_root, args.state_dir)
            if result["status"] == "blocked":
                print(json.dumps(result, sort_keys=True))
                return 2
        elif args.command == "disable":
            result = set_disabled(args.project_root, args.state_dir)
        elif args.command == "enable":
            result = set_enabled(args.project_root, args.state_dir)
            if result["status"] == "blocked":
                print(json.dumps(result, sort_keys=True))
                return 2
        elif args.command == "discover":
            result = request_discovery(args.project_root, args.state_dir)
        elif args.command == "observation-gap":
            result = observation_gap(args.state_dir)
        elif args.command == "discovery-next":
            result = discovery_next(args.project_root, args.state_dir)
        elif args.command == "discovery-result":
            if not args.payload:
                raise ValueError("--payload is required")
            result = discovery_result(args.project_root, args.state_dir, json.loads(args.payload))
        elif args.command == "sync":
            result = sync(args.project_root, args.state_dir)
        elif args.command == "actions":
            result = pending_actions(args.state_dir)
        elif args.command == "intents":
            result = uncertain_intents(args.state_dir)
        elif args.command == "done":
            if not args.action_id:
                raise ValueError("--action-id is required")
            result = complete_action(args.state_dir, args.action_id)
        elif args.command == "assignment-changed":
            if not args.project:
                raise ValueError("--project is required")
            result = assignment_changed(args.project_root, args.state_dir, args.project)
            result["retired_cleanup"] = cleanup_retired_now(args.project_root, args.state_dir, args.project)
        elif args.command == "suspend":
            if not args.project or not args.generation or not args.reason:
                raise ValueError("--project, --generation, and --reason are required")
            result = suspend_assignment(args.state_dir, args.project, args.generation, args.reason)
        elif args.command == "resume":
            if not args.project or not args.generation:
                raise ValueError("--project and --generation are required")
            result = resume_assignment(args.state_dir, args.project, args.generation)
        elif args.command == "leftover":
            if not args.action_id or not args.reason:
                raise ValueError("--action-id and --reason are required")
            result = record_leftover(args.state_dir, args.action_id, args.reason)
        elif args.command == "claim":
            result = claim_due(args.project_root, args.state_dir)
        elif args.command == "validate":
            if not args.nonce:
                raise ValueError("--nonce is required")
            result = validate_claim(args.project_root, args.state_dir, args.nonce)
        elif args.command == "result":
            if not args.nonce or not args.outcome:
                raise ValueError("--nonce and --outcome are required")
            result = record_result(args.project_root, args.state_dir, args.nonce, args.outcome,
                                   args.message_id, args.sent_at, args.retry_after)
        else:
            if is_disabled(args.state_dir):
                print(json.dumps(status(args.state_dir, args.project_root), sort_keys=True))
                return 0
            lock_path = args.state_dir / "worker.lock"
            EVENTS.private_directory(args.state_dir)
            with lock_path.open("a+") as lock:
                os.chmod(lock_path, 0o600)
                if not filelock.try_lock(lock):
                    raise ValueError("conversation observer is already running")
                suspend_interrupted_sends(args.state_dir)
                observer_env = {**os.environ, "CCDM_REMINDER_PROJECT_ROOT": str(args.project_root),
                                "CCDM_REMINDER_STATE_DIR": str(args.state_dir)}
                observer_args = [os.environ.get("CCDM_REMINDER_NODE", "node"),
                                             str(Path(__file__).with_name("conversation-reminder-observer.js")),
                                             "--project-root", str(args.project_root), "--state-dir", str(args.state_dir)]
                if args.command == "recover":
                    sync(args.project_root, args.state_dir)
                    try:
                        completed = subprocess.run([*observer_args, "--recover-once"], env=observer_env,
                                                   capture_output=True, text=True, timeout=30,
                                                   creationflags=exe.child_console_flags())
                    except subprocess.TimeoutExpired as error:
                        raise ValueError("recovery timed out; retry after checking Discord access") from error
                    if completed.returncode:
                        raise ValueError("recovery could not inspect Discord; check assignment, credentials, and channel access")
                    result = json.loads(completed.stdout)
                    result["readiness"] = status(args.state_dir, args.project_root)["readiness"]
                    print(json.dumps(result, sort_keys=True))
                    return 0
                observer = start_observer(observer_args, observer_env)
                try:
                    while not is_disabled(args.state_dir):
                        sync(args.project_root, args.state_dir)
                        if observer.poll() is not None:
                            raise ValueError("conversation observer stopped")
                        time.sleep(0.5)
                finally:
                    stop_observer(observer)
            result = status(args.state_dir, args.project_root)
        print(json.dumps(result, sort_keys=True))
        return 0
    except (OSError, ValueError, sqlite3.Error, json.JSONDecodeError) as error:
        print(json.dumps({"status": "blocked", "reason": str(error)}, sort_keys=True))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
