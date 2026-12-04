#!/usr/bin/env python3
"""Unit tests for agents/ccdm_state.py (W1b status table & cheap exporter)."""
import json
import os
import sqlite3
import subprocess
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ccdm_state


THREADS_SCHEMA = """
CREATE TABLE threads (
    thread_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    name TEXT NOT NULL,
    parent_channel_id TEXT,
    created_at TEXT NOT NULL,
    provider TEXT,
    account TEXT,
    model TEXT,
    effort TEXT,
    resolved_provider TEXT,
    resolved_account TEXT,
    resolved_model TEXT,
    resolved_effort TEXT,
    state TEXT NOT NULL,
    stop_reason TEXT,
    whose_turn TEXT,
    last_owner_activity_at TEXT,
    last_agent_reply_at TEXT,
    last_input_at TEXT,
    turn_end_seen TEXT,
    turn_outcome TEXT,
    queue_position INTEGER
);
"""

REMINDERS_SCHEMA = """
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE conversations (
    project TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    state TEXT NOT NULL,
    response_at TEXT,
    due_at TEXT,
    consecutive_reminders INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project, conversation_id)
);
"""


def write_json(path, obj, mtime_dt=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj), encoding="utf-8")
    if mtime_dt is not None:
        ts = mtime_dt.timestamp()
        os.utime(path, (ts, ts))


def base_thread(**overrides):
    row = {
        "thread_id": "100",
        "project": "alpha",
        "name": "t",
        "parent_channel_id": "900",
        "created_at": "2026-12-01T10:00:00Z",
        "provider": "claude",
        "account": "acct-a",
        "model": "claude-opus-4-5",
        "effort": "high",
        "resolved_provider": "claude",
        "resolved_account": "acct-a",
        "resolved_model": "claude-opus-4-5",
        "resolved_effort": "high",
        "state": "live",
        "stop_reason": None,
        "whose_turn": "owner",
        "last_owner_activity_at": "2026-12-02T09:00:00Z",
        "last_agent_reply_at": None,  # often NULL in threads table
        "last_input_at": "2026-12-02T09:00:00Z",
        "turn_end_seen": "2026-12-02T09:05:00Z",
        "turn_outcome": "completed",
        "queue_position": None,
    }
    row.update(overrides)
    return row


class CcdmStateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.state_dir = self.root / "ccdm"
        self.out_file = self.root / "out" / "state.json"
        self.now = datetime(2026, 12, 2, 10, 0, 0, tzinfo=timezone.utc)

    def tearDown(self):
        self.tmp.cleanup()

    def _init_dbs(self, thread_rows=(), reminder_disabled="1", fake_reminder_rows=0):
        t_db = self.state_dir / "thread-supervisor" / "threads.sqlite3"
        t_db.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(str(t_db))
        con.executescript(THREADS_SCHEMA)
        if thread_rows:
            cols = list(thread_rows[0].keys())
            sql = "INSERT INTO threads (" + ",".join(cols) + ") VALUES (" + ",".join("?" for _ in cols) + ")"
            for row in thread_rows:
                con.execute(sql, [row.get(c) for c in cols])
        con.commit()
        con.close()

        r_db = self.state_dir / "conversation-reminders" / "conversations.sqlite3"
        r_db.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(str(r_db))
        con.executescript(REMINDERS_SCHEMA)
        if reminder_disabled is not None:
            con.execute("INSERT INTO settings (key, value) VALUES ('disabled', ?)", (reminder_disabled,))
        for i in range(fake_reminder_rows):
            con.execute(
                "INSERT INTO conversations VALUES (?, ?, ?, 'awaiting-owner', '2026-10-30T20:00:00Z', '2026-11-01T15:00:00Z', 5)",
                (f"stale-proj-{i}", f"8000{i}", f"8000{i}"),
            )
        con.commit()
        con.close()

    def _add_launch(self, project, thread_id=None, ready=None, activity=None, activity_mtime=None, context=None):
        base = self.state_dir / "router" / "launches" / project
        if thread_id:
            base = base / "threads" / thread_id
        if ready is not None:
            write_json(base / "ready.json", ready)
        if activity is not None:
            write_json(base / "activity.json", activity, mtime_dt=activity_mtime)
        if context is not None:
            write_json(base / "context.json", context)

    def test_status_table_all_rows_and_reminders_ignored(self):
        # Include 19 stale awaiting-owner rows in reminders DB; NONE must appear in state.json!
        self._init_dbs(
            thread_rows=[
                # 1. closed -> NOT exported (but still contributes to choices!)
                base_thread(
                    thread_id="100", name="closed-done", state="closed",
                    resolved_provider="gemini", resolved_account="g-old", resolved_model="gemini-2.5-pro", resolved_effort="low",
                    last_input_at="2026-11-20T10:00:00Z", last_owner_activity_at="2026-11-20T10:00:00Z", turn_end_seen="2026-11-20T10:05:00Z",
                ),
                # 2. stuck: turn_running true and activity.json mtime > 6h old
                base_thread(
                    thread_id="101", name="stuck-run", state="live", whose_turn="agent",
                    last_input_at="2026-12-02T02:30:00Z", turn_end_seen="2026-12-02T02:00:00Z",
                ),
                # 3a. working: turn_running true and activity.json mtime recent
                base_thread(
                    thread_id="102", name="working-run", state="live", whose_turn="agent",
                    last_input_at="2026-12-02T09:48:00Z", turn_end_seen="2026-12-02T09:30:00Z",
                ),
                # 3b. working: whose_turn=agent + booting (even with turn_running false)
                base_thread(
                    thread_id="103", name="booting-run", state="booting", whose_turn="agent",
                    last_input_at="2026-12-02T09:59:00Z", turn_end_seen=None,
                ),
                # 4a. unanswered: whose_turn=agent, not running, stopped
                base_thread(
                    thread_id="104", name="waiting-stopped", state="stopped", stop_reason="evicted", whose_turn="agent",
                    last_input_at="2026-12-02T09:40:00Z", turn_end_seen="2026-12-02T09:00:00Z",
                ),
                # 4b. unanswered: whose_turn=agent, not running, queued (#2)
                base_thread(
                    thread_id="105", name="waiting-queued", state="queued", queue_position=2, whose_turn="agent",
                    last_input_at="2026-12-02T09:55:00Z", turn_end_seen=None,
                ),
                # 5a. failed: whose_turn=owner + turn_outcome=failed
                base_thread(
                    thread_id="106", name="failed-db", state="stopped", stop_reason="operator",
                    whose_turn="owner", turn_outcome="failed", turn_end_seen="2026-12-02T09:10:00Z",
                ),
                # 5b. failed: whose_turn=owner + activity.last_ordinary_turn_outcome=failed
                base_thread(
                    thread_id="107", name="failed-act", state="live",
                    whose_turn="owner", turn_outcome="completed", turn_end_seen=None,
                ),
                # 6. paused: activity.paused true (overrides your-turn)
                base_thread(
                    thread_id="108", name="paused-thread", state="live",
                    whose_turn="owner", turn_outcome="completed", turn_end_seen="2026-12-02T08:00:00Z",
                ),
                # 7a. your-turn (live) with oldest minimal activity.json {last_turn_end_at, turn_running} and NULL turn_end_seen & NULL last_agent_reply_at
                base_thread(
                    thread_id="109", name="your-turn-minimal-act", state="live",
                    whose_turn="owner", turn_outcome="completed", turn_end_seen=None, last_agent_reply_at=None,
                    resolved_provider="codex", resolved_account="work-codex", resolved_model="gpt-5-codex", resolved_effort="medium",
                ),
                # 7b. your-turn (stopped/crashed) -> still your-turn (stop_reason in metadata for tooltip only!)
                base_thread(
                    thread_id="110", name="your-turn-stopped", state="stopped", stop_reason="crashed",
                    whose_turn="owner", turn_outcome="completed", turn_end_seen="2026-12-02T07:00:00Z",
                ),
                # 8. idle: no input yet (whose_turn=None)
                base_thread(
                    thread_id="111", name="idle-fresh", state="stopped", stop_reason="auto-archive",
                    whose_turn=None, turn_outcome=None, last_input_at=None, turn_end_seen=None,
                ),
            ],
            reminder_disabled="1",
            fake_reminder_rows=19,
        )

        # Stuck activity_mtime = 7h ago
        self._add_launch(
            "alpha", "101",
            ready={"ok": True, "scope": {"channel_id": "101", "parent_channel_id": "900", "thread_id": "101", "project": "alpha"}},
            activity={"turn_running": True, "last_turn_end_at": "2026-12-02T02:00:00Z"},
            activity_mtime=self.now - timedelta(hours=7),
            context={"context_pct": 65},
        )
        # Working activity_mtime = 12m ago
        self._add_launch(
            "alpha", "102",
            ready={"ok": True, "scope": {"channel_id": "102", "parent_channel_id": "900", "thread_id": "102", "project": "alpha"}},
            activity={"turn_running": True, "last_turn_end_at": "2026-12-02T09:30:00Z"},
            activity_mtime=self.now - timedelta(minutes=12),
            context={"context_pct": 52},
        )
        # Failed via last_ordinary_turn_outcome; waiting_since falls back to last_ordinary_turn_end_at
        self._add_launch(
            "alpha", "107",
            ready={"ok": True, "scope": {"channel_id": "107", "parent_channel_id": "900", "thread_id": "107", "project": "alpha"}},
            activity={"turn_running": False, "last_ordinary_turn_end_at": "2026-12-02T08:45:00Z", "last_ordinary_turn_outcome": "failed"},
            activity_mtime=self.now - timedelta(minutes=75),
        )
        # Paused
        self._add_launch(
            "alpha", "108",
            ready={"ok": True, "scope": {"channel_id": "108", "parent_channel_id": "900", "thread_id": "108", "project": "alpha"}},
            activity={"turn_running": False, "paused": True, "last_turn_end_at": "2026-12-02T08:00:00Z"},
            activity_mtime=self.now - timedelta(hours=2),
        )
        # Minimal oldest activity.json: ONLY {last_turn_end_at, turn_running}
        self._add_launch(
            "alpha", "109",
            ready={"ok": True, "scope": {"channel_id": "109", "parent_channel_id": "900", "thread_id": "109", "project": "alpha"}},
            activity={"last_turn_end_at": "2026-12-02T08:00:00Z", "turn_running": False},
            activity_mtime=self.now - timedelta(hours=2),
            context={"context_pct": 78},
        )
        # Project channel with context.json only
        self._add_launch(
            "proj-chan",
            ready={"ok": True, "scope": {"channel_id": "501", "project": "proj-chan"}},
            context={"context_pct": 41},
        )

        data = ccdm_state.build_state(self.state_dir, now=self.now)
        self.assertEqual(data["errors"], [])
        self.assertIs(data["reminders_off"], True)

        by_id = {c["channel_id"]: c for c in data["conversations"]}
        # Closed omitted; none of the 19 stale reminders rows exported!
        self.assertNotIn("100", by_id)
        self.assertNotIn("80000", by_id)
        self.assertEqual(len(by_id), 12)  # 11 threads + 1 project channel

        # No reminders / next_reminder_at / last_agent_reply_at keys
        for c in data["conversations"]:
            self.assertNotIn("reminders", c)
            self.assertNotIn("next_reminder_at", c)
            self.assertNotIn("last_agent_reply_at", c)

        self.assertEqual(by_id["101"]["status"], "stuck")
        self.assertEqual(by_id["101"]["activity_mtime"], "2026-12-02T03:00:00Z")
        self.assertEqual(by_id["102"]["status"], "working")
        self.assertEqual(by_id["102"]["working_since"], "2026-12-02T09:48:00Z")
        self.assertEqual(by_id["103"]["status"], "working")
        self.assertEqual(by_id["104"]["status"], "unanswered")
        self.assertEqual(by_id["105"]["status"], "unanswered")
        self.assertEqual(by_id["105"]["queue_position"], 2)
        self.assertEqual(by_id["106"]["status"], "failed")
        self.assertEqual(by_id["107"]["status"], "failed")
        self.assertEqual(by_id["107"]["waiting_since"], "2026-12-02T08:45:00Z")
        self.assertEqual(by_id["108"]["status"], "paused")
        # 109: minimal activity.json {last_turn_end_at, turn_running} with NULL turn_end_seen & NULL last_agent_reply_at
        self.assertEqual(by_id["109"]["status"], "your-turn")
        self.assertEqual(by_id["109"]["waiting_since"], "2026-12-02T08:00:00Z")
        self.assertEqual(by_id["109"]["parent_channel_id"], "900")
        # 110: stopped/crashed is still your-turn with stop_reason kept for tooltip
        self.assertEqual(by_id["110"]["status"], "your-turn")
        self.assertEqual(by_id["110"]["session"], "stopped")
        self.assertEqual(by_id["110"]["stop_reason"], "crashed")
        self.assertEqual(by_id["110"]["turn_end_seen"], "2026-12-02T07:00:00Z")
        # 111: idle
        self.assertEqual(by_id["111"]["status"], "idle")
        # 501: project channel has status=None and context_pct=41
        self.assertEqual(by_id["501"]["kind"], "channel")
        self.assertIsNone(by_id["501"]["status"])
        self.assertEqual(by_id["501"]["context_pct"], 41)

        self.assertEqual(data["counts"], {
            "stuck": 1,
            "working": 2,
            "unanswered": 2,
            "failed": 2,
            "paused": 1,
            "your_turn": 2,
            "idle": 1,
            "live": 5,
        })

        # choices include distinct resolved provider/account/model/effort sorted newest first
        provs = [p["value"] for p in data["choices"]["providers"]]
        self.assertEqual(provs, ["claude", "codex", "gemini"])
        self.assertTrue(any(a["value"] == "work-codex" and a["provider"] == "codex" for a in data["choices"]["accounts"]))
        self.assertTrue(any(m["value"] == "gemini-2.5-pro" for m in data["choices"]["models"]))
        self.assertEqual({e["value"] for e in data["choices"]["efforts"]}, {"high", "medium", "low"})

    def test_unchanged_input_early_exit_and_wal_invalidation(self):
        self._init_dbs(thread_rows=[base_thread(thread_id="201", state="live", whose_turn="owner")])
        (self.state_dir / "router" / "launches").mkdir(parents=True, exist_ok=True)
        t0 = self.now
        status1, d1 = ccdm_state.export_state(self.state_dir, self.out_file, now=t0)
        self.assertEqual(status1, "written")
        ino1 = self.out_file.stat().st_ino

        # Same inputs 10 s later -> early exit ("skipped"), same inode, no JSON load
        status2, d2 = ccdm_state.export_state(self.state_dir, self.out_file, now=t0 + timedelta(seconds=10))
        self.assertEqual(status2, "skipped")
        self.assertIsNone(d2)
        self.assertEqual(self.out_file.stat().st_ino, ino1)
        self.assertEqual(json.loads(self.out_file.read_text(encoding="utf-8"))["generated_at"], d1["generated_at"])

        # Same inputs 50 s later -> heartbeat refreshes generated_at without rebuilding
        status3, d3 = ccdm_state.export_state(self.state_dir, self.out_file, now=t0 + timedelta(seconds=50))
        self.assertEqual(status3, "heartbeat")
        self.assertEqual(d3["generated_at"], ccdm_state.format_iso(t0 + timedelta(seconds=50)))

        # Touching -wal file invalidates input_signature -> full write
        wal = self.state_dir / "thread-supervisor" / "threads.sqlite3-wal"
        wal.write_bytes(b"wal-change")
        status4, d4 = ccdm_state.export_state(self.state_dir, self.out_file, now=t0 + timedelta(seconds=55))
        self.assertEqual(status4, "written")
        self.assertNotEqual(d4["input_signature"], d1["input_signature"])

    def test_reminders_settings_and_ready_json_invalidate_cache(self):
        self._init_dbs(
            thread_rows=[base_thread(thread_id="202", state="live", whose_turn="owner")],
            reminder_disabled="1",
        )
        self._add_launch(
            "proj-ready",
            ready={"ok": False, "scope": {"channel_id": "502", "project": "proj-ready"}},
        )
        t0 = self.now
        status1, d1 = ccdm_state.export_state(self.state_dir, self.out_file, now=t0)
        self.assertEqual(status1, "written")
        self.assertIs(d1["reminders_off"], True)
        ch1 = {c["channel_id"]: c for c in d1["conversations"]}["502"]
        self.assertEqual(ch1["session"], "none")

        # Unchanged 5 s later -> skipped
        status2, _ = ccdm_state.export_state(self.state_dir, self.out_file, now=t0 + timedelta(seconds=5))
        self.assertEqual(status2, "skipped")

        # Reminders-settings-only change invalidates signature and updates reminders_off
        r_db = self.state_dir / "conversation-reminders" / "conversations.sqlite3"
        prev_mtime_ns = r_db.stat().st_mtime_ns
        con = sqlite3.connect(str(r_db))
        con.execute("UPDATE settings SET value = '0' WHERE key = 'disabled'")
        con.commit()
        con.close()
        if r_db.stat().st_mtime_ns == prev_mtime_ns:
            os.utime(r_db, ns=(prev_mtime_ns + 1_000_000, prev_mtime_ns + 1_000_000))

        status3, d3 = ccdm_state.export_state(self.state_dir, self.out_file, now=t0 + timedelta(seconds=10))
        self.assertEqual(status3, "written")
        self.assertNotEqual(d3["input_signature"], d1["input_signature"])
        self.assertIs(d3["reminders_off"], False)
        on_disk = json.loads(self.out_file.read_text(encoding="utf-8"))
        self.assertIs(on_disk["reminders_off"], False)

        # Updating only ready.json invalidates signature and refreshes channel readiness
        ready_path = self.state_dir / "router" / "launches" / "proj-ready" / "ready.json"
        prev_ready_ns = ready_path.stat().st_mtime_ns
        write_json(ready_path, {"ok": True, "scope": {"channel_id": "502", "project": "proj-ready"}})
        if ready_path.stat().st_mtime_ns == prev_ready_ns:
            os.utime(ready_path, ns=(prev_ready_ns + 1_000_000, prev_ready_ns + 1_000_000))

        status4, d4 = ccdm_state.export_state(self.state_dir, self.out_file, now=t0 + timedelta(seconds=15))
        self.assertEqual(status4, "written")
        self.assertNotEqual(d4["input_signature"], d3["input_signature"])
        ch4 = {c["channel_id"]: c for c in d4["conversations"]}["502"]
        self.assertEqual(ch4["session"], "live")

    def test_missing_files_and_bad_tables_never_crash(self):
        data = ccdm_state.build_state(self.root / "nonexistent", now=self.now)
        self.assertEqual(data["conversations"], [])
        self.assertIsNone(data["reminders_off"])
        self.assertGreaterEqual(len(data["errors"]), 2)

        t_db = self.state_dir / "thread-supervisor" / "threads.sqlite3"
        t_db.parent.mkdir(parents=True, exist_ok=True)
        sqlite3.connect(str(t_db)).close()
        bad_dir = self.state_dir / "router" / "launches" / "broken"
        bad_dir.mkdir(parents=True, exist_ok=True)
        (bad_dir / "ready.json").write_text("{bad", encoding="utf-8")

        data2 = ccdm_state.build_state(self.state_dir, now=self.now)
        self.assertTrue(any("threads table missing" in e for e in data2["errors"]))
        self.assertTrue(any("broken/ready.json" in e for e in data2["errors"]))

    def test_atomic_write_and_cli_env_overrides(self):
        self._init_dbs(thread_rows=[base_thread(thread_id="301", state="live", whose_turn="owner")])
        (self.state_dir / "router" / "launches").mkdir(parents=True, exist_ok=True)
        self.out_file.parent.mkdir(parents=True, exist_ok=True)
        self.out_file.write_text('{"old": true}', encoding="utf-8")
        old_inode = self.out_file.stat().st_ino

        script = Path(__file__).resolve().parent / "ccdm_state.py"
        env = dict(os.environ)
        env["CCDM_STATE_DIR"] = str(self.state_dir)
        env["AGENTS_OUT"] = str(self.out_file)
        t0 = time.monotonic()
        proc = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", str(script)],
            env=env, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertLess(time.monotonic() - t0, 2.0)
        self.assertNotEqual(old_inode, self.out_file.stat().st_ino)
        self.assertEqual(sorted(p.name for p in self.out_file.parent.iterdir()), ["state.json", "state.json.sig"])
        self.assertEqual(self.out_file.stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.out_file.parent / "state.json.sig").stat().st_mode & 0o777, 0o600)

        parsed = json.loads(self.out_file.read_text(encoding="utf-8"))
        self.assertEqual(parsed["counts"]["your_turn"], 1)
        self.assertIs(parsed["reminders_off"], True)

    def test_failed_read_never_caches_signature_and_retries_next_run(self):
        # Finding 5: when errors is non-empty, input_signature is None and no .sig cache is kept,
        # so the very next run rebuilds even if input files did not change.
        t_db = self.state_dir / "thread-supervisor" / "threads.sqlite3"
        t_db.parent.mkdir(parents=True, exist_ok=True)
        sqlite3.connect(str(t_db)).close()  # missing threads table -> error
        (self.state_dir / "router" / "launches").mkdir(parents=True, exist_ok=True)

        status1, d1 = ccdm_state.export_state(self.state_dir, self.out_file, now=self.now)
        self.assertEqual(status1, "written")
        self.assertTrue(d1["errors"])
        self.assertIsNone(d1["input_signature"])
        self.assertFalse((self.out_file.parent / "state.json.sig").exists())

        # 10 s later with zero changes to inputs -> MUST NOT skip!
        status2, d2 = ccdm_state.export_state(self.state_dir, self.out_file, now=self.now + timedelta(seconds=10))
        self.assertEqual(status2, "written")
        self.assertIsNone(d2["input_signature"])

    def test_main_catches_errors_exits_zero_and_caps_err_log(self):
        # Finding 6: permanent write error writes one short line, exits 0, and caps redirected stderr log size.
        self._init_dbs(thread_rows=[base_thread(thread_id="401")])
        blocker = self.root / "not-a-dir"
        blocker.write_text("file", encoding="utf-8")
        bad_out = blocker / "state.json"

        err_log = self.root / "ccdm_state.err.log"
        err_log.write_bytes(b"x" * (ccdm_state.MAX_ERR_LOG_BYTES + 1024))

        script = Path(__file__).resolve().parent / "ccdm_state.py"
        env = dict(os.environ, CCDM_STATE_DIR=str(self.state_dir), AGENTS_OUT=str(bad_out))
        with open(err_log, "r+b") as fh:
            fh.seek(0, os.SEEK_END)
            proc = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(script)],
                env=env, stdout=subprocess.PIPE, stderr=fh, timeout=10,
            )
        self.assertEqual(proc.returncode, 0)
        text = err_log.read_text(encoding="utf-8")
        self.assertLess(len(text), 500)
        self.assertNotIn("Traceback", text)
        self.assertEqual(len(text.splitlines()), 1)
        self.assertTrue(text.startswith("ccdm_state: "))

    def test_skip_path_avoids_heavy_imports(self):
        # Finding 7: unchanged skip run must not import json, sqlite3, tempfile, or urllib.
        self._init_dbs(thread_rows=[base_thread(thread_id="501", state="live", whose_turn="owner")])
        (self.state_dir / "router" / "launches").mkdir(parents=True, exist_ok=True)
        script_dir = str(Path(__file__).resolve().parent)
        ccdm_state.export_state(self.state_dir, self.out_file)

        probe = (
            "import sys; sys.path.insert(0, sys.argv[1]); import ccdm_state; "
            "st, data = ccdm_state.export_state(sys.argv[2], sys.argv[3]); "
            "heavy = [m for m in ('json', 'sqlite3', 'tempfile', 'urllib') if m in sys.modules]; "
            "print(st, ','.join(heavy))"
        )
        proc = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", "-c", probe, script_dir, str(self.state_dir), str(self.out_file)],
            capture_output=True, text=True, check=True, timeout=10,
        )
        self.assertEqual(proc.stdout.strip(), "skipped")

    def test_ccdm_state_dir_strictly_readonly_never_modified(self):
        # Test gap: prove exporter never creates, deletes, resizes, or changes mtime of ANY file in CCDM state dir.
        self._init_dbs(
            thread_rows=[
                base_thread(thread_id="601", state="live", whose_turn="owner"),
                base_thread(thread_id="602", state="stopped", stop_reason="operator", whose_turn="owner", turn_outcome="failed"),
            ],
            reminder_disabled="1",
            fake_reminder_rows=3,
        )
        self._add_launch(
            "alpha", "601",
            ready={"ok": True, "scope": {"channel_id": "601", "parent_channel_id": "900", "thread_id": "601", "project": "alpha"}},
            activity={"turn_running": False, "last_turn_end_at": "2026-12-02T09:05:00Z"},
            activity_mtime=self.now - timedelta(minutes=55),
            context={"context_pct": 44},
        )

        # Make every file in state_dir read-only (0444) and snapshot path, size, mtime_ns recursively.
        def snapshot(root):
            snap = {}
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames.sort()
                for name in sorted(filenames):
                    p = os.path.join(dirpath, name)
                    st = os.stat(p)
                    snap[os.path.relpath(p, root)] = (st.st_size, st.st_mtime_ns)
            return snap

        ro_files = []
        for dirpath, _, filenames in os.walk(self.state_dir):
            for name in filenames:
                p = os.path.join(dirpath, name)
                os.chmod(p, 0o444)
                ro_files.append(p)
        try:
            before = snapshot(self.state_dir)
            self.assertGreaterEqual(len(before), 5)

            script = Path(__file__).resolve().parent / "ccdm_state.py"
            env = dict(os.environ, CCDM_STATE_DIR=str(self.state_dir), AGENTS_OUT=str(self.out_file))
            # Run twice (full read + skip path)
            for _ in range(2):
                proc = subprocess.run(
                    ["/usr/bin/python3", "-I", "-B", str(script)],
                    env=env, capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)

            after = snapshot(self.state_dir)
            self.assertEqual(before, after)
            parsed = json.loads(self.out_file.read_text(encoding="utf-8"))
            self.assertEqual(parsed["errors"], [])
            self.assertEqual(len(parsed["conversations"]), 2)
        finally:
            for p in ro_files:
                try:
                    os.chmod(p, 0o644)
                except OSError:
                    pass


if __name__ == "__main__":
    unittest.main()
