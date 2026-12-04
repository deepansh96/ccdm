#!/usr/bin/env python3
"""Export read-only CCDM agent conversation state as JSON for AgentsPanel.

Reads (strictly read-only):
  - <CCDM_STATE_DIR>/thread-supervisor/threads.sqlite3 (table: threads)
  - <CCDM_STATE_DIR>/conversation-reminders/conversations.sqlite3 (table: settings, disabled flag only)
  - <CCDM_STATE_DIR>/router/launches/<project>/[threads/<thread_id>/]{ready,activity,context}.json

Writes atomically to <AGENTS_OUT> (default:
~/Library/Application Support/BetterDiscord/agents-panel/state.json) and caches
the skip-path fingerprint in <AGENTS_OUT>.sig so unchanged 10 s runs avoid
importing json/sqlite3/tempfile/urllib/datetime.

Stdlib only; Python 3.9+ compatible; no daemon or watch mode (scheduled via launchd).
"""
import os
import sys
import time


DEFAULT_STATE_DIR = os.path.join(os.path.expanduser("~"), ".local", "state", "ccdm")
DEFAULT_OUT = os.path.join(
    os.path.expanduser("~"),
    "Library",
    "Application Support",
    "BetterDiscord",
    "agents-panel",
    "state.json",
)

VALID_SESSIONS = ("live", "queued", "stopped", "closed", "booting", "none")
STUCK_SECONDS = 6 * 3600       # CCDM treats a turn_running with unchanged activity.json > 6 h as stuck
HEARTBEAT_SECONDS = 45         # refresh generated_at once per ~45 s when inputs are unchanged (plugin STALE_MS is 150 s)
MAX_ERR_LOG_BYTES = 65536      # cap redirected stderr log file so a persistent fault cannot grow unbounded


def _epoch_from_now(now):
    if now is None:
        return time.time()
    if isinstance(now, (int, float)):
        return float(now)
    return now.timestamp()


def _format_epoch_iso(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def parse_iso(value):
    """Parse an ISO-8601 timestamp string into a UTC datetime, or None."""
    if not value or not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    from datetime import datetime, timezone

    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def format_iso(dt):
    """Format a datetime as UTC ISO-8601 with trailing Z."""
    if dt is None:
        return None
    from datetime import timezone

    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def normalize_iso(value):
    """Normalize an ISO-8601 string to UTC YYYY-MM-DDTHH:MM:SSZ, or None."""
    dt = parse_iso(value)
    return format_iso(dt) if dt is not None else None


def latest_iso(*values):
    """Return the latest valid normalized ISO timestamp among values, or None."""
    best_dt = None
    for val in values:
        dt = parse_iso(val)
        if dt is not None and (best_dt is None or dt > best_dt):
            best_dt = dt
    return format_iso(best_dt) if best_dt is not None else None


def clean_str(value):
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def clean_pct(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    import math

    val = float(value)
    if not math.isfinite(val):
        return None
    return int(round(max(0.0, min(100.0, val))))


def clean_int(value, minimum=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    import math

    val = float(value)
    if not math.isfinite(val):
        return None
    out = int(val)
    if minimum is not None and out < minimum:
        return minimum
    return out


def sqlite_ro_connect(db_path):
    """Open a SQLite database strictly read-only via file: URI (never writes/checkpoints)."""
    import sqlite3
    from urllib.parse import quote

    uri = "file:" + quote(str(db_path), safe="/:") + "?mode=ro"
    return sqlite3.connect(uri, uri=True, timeout=5)


def _stat_sig(path):
    try:
        st = os.stat(path)
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return "missing"


def compute_input_signature(state_dir):
    """Cheap input signature using only stat() calls (zero SQLite opens, zero JSON reads).

    Includes mtime_ns + size of threads.sqlite3 (and its -wal file),
    conversation-reminders/conversations.sqlite3 (and its -wal / -shm files),
    plus the newest mtime_ns, file count, and total size of ready.json /
    activity.json / context.json under router/launches/.
    """
    root = os.fspath(state_dir)
    t_db = os.path.join(root, "thread-supervisor", "threads.sqlite3")
    r_db = os.path.join(root, "conversation-reminders", "conversations.sqlite3")
    parts = [
        "t=" + _stat_sig(t_db),
        "tw=" + _stat_sig(t_db + "-wal"),
        "r=" + _stat_sig(r_db),
        "rw=" + _stat_sig(r_db + "-wal"),
        "rs=" + _stat_sig(r_db + "-shm"),
    ]

    launches_dir = os.path.join(root, "router", "launches")
    newest_ns = 0
    file_count = 0
    total_size = 0

    def scan_launch(dir_path):
        nonlocal newest_ns, file_count, total_size
        for name in ("ready.json", "activity.json", "context.json"):
            try:
                st = os.stat(os.path.join(dir_path, name))
            except OSError:
                continue
            file_count += 1
            total_size += st.st_size
            if st.st_mtime_ns > newest_ns:
                newest_ns = st.st_mtime_ns

    try:
        with os.scandir(launches_dir) as it:
            for entry in it:
                if not entry.is_dir(follow_symlinks=False):
                    continue
                scan_launch(entry.path)
                t_dir = os.path.join(entry.path, "threads")
                try:
                    with os.scandir(t_dir) as tit:
                        for tentry in tit:
                            if tentry.is_dir(follow_symlinks=False):
                                scan_launch(tentry.path)
                except OSError:
                    pass
    except OSError:
        parts.append("l=missing")
    else:
        parts.append(f"l={newest_ns}:{file_count}:{total_size}")

    return "|".join(parts)


def read_reminders_off(state_dir, errors):
    """Read only the settings.disabled flag from conversation-reminders/conversations.sqlite3.

    Does NOT read the conversations table (only the disabled flag is needed here).
    """
    import sqlite3

    db_path = os.path.join(os.fspath(state_dir), "conversation-reminders", "conversations.sqlite3")
    if not os.path.isfile(db_path):
        return None
    con = None
    try:
        con = sqlite_ro_connect(db_path)
        cols = {row[1] for row in con.execute("PRAGMA table_info(settings)").fetchall()}
        if "key" not in cols or "value" not in cols:
            return None
        row = con.execute("SELECT value FROM settings WHERE key = 'disabled'").fetchone()
        if row is None:
            return False
        val = str(row[0]).strip().lower()
        return val in ("1", "true", "yes")
    except sqlite3.Error as exc:
        errors.append(f"conversations.sqlite3 settings: {exc}")
        return None
    finally:
        if con is not None:
            try:
                con.close()
            except sqlite3.Error:
                pass


def read_threads(state_dir, errors):
    """Read threads table from thread-supervisor/threads.sqlite3."""
    import sqlite3

    db_path = os.path.join(os.fspath(state_dir), "thread-supervisor", "threads.sqlite3")
    if not os.path.isfile(db_path):
        errors.append("threads.sqlite3 missing")
        return {}
    con = None
    try:
        con = sqlite_ro_connect(db_path)
        con.row_factory = sqlite3.Row
        cols = {
            row["name"]
            for row in con.execute("PRAGMA table_info(threads)").fetchall()
        }
        if not cols:
            errors.append("threads table missing")
            return {}
        wanted = [
            "thread_id",
            "project",
            "name",
            "parent_channel_id",
            "created_at",
            "provider",
            "account",
            "model",
            "effort",
            "resolved_provider",
            "resolved_account",
            "resolved_model",
            "resolved_effort",
            "state",
            "stop_reason",
            "whose_turn",
            "last_owner_activity_at",
            "last_input_at",
            "turn_end_seen",
            "turn_outcome",
            "queue_position",
        ]
        present = [c for c in wanted if c in cols]
        if "thread_id" not in present:
            errors.append("threads table missing thread_id column")
            return {}
        rows = con.execute("SELECT " + ", ".join(present) + " FROM threads").fetchall()
        out = {}
        for row in rows:
            tid = clean_str(row["thread_id"])
            if not tid:
                continue
            out[tid] = {k: row[k] for k in present}
        return out
    except sqlite3.Error as exc:
        errors.append(f"threads.sqlite3: {exc}")
        return {}
    finally:
        if con is not None:
            try:
                con.close()
            except sqlite3.Error:
                pass


def _read_json_file(path, errors, label):
    if not os.path.isfile(path):
        return None
    import json

    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            return data
        errors.append(f"{label}: expected JSON object")
        return None
    except (OSError, ValueError) as exc:
        errors.append(f"{label}: {exc}")
        return None


def _load_launch_dir(launch_dir, project_hint, kind_hint, thread_id_hint, errors):
    ready = _read_json_file(os.path.join(launch_dir, "ready.json"), errors, f"{project_hint}/ready.json")
    activity_path = os.path.join(launch_dir, "activity.json")
    activity = _read_json_file(activity_path, errors, f"{project_hint}/activity.json")
    context = _read_json_file(os.path.join(launch_dir, "context.json"), errors, f"{project_hint}/context.json")

    if ready is None and activity is None and context is None:
        return None

    scope = ready.get("scope") if isinstance(ready, dict) and isinstance(ready.get("scope"), dict) else {}
    channel_id = (
        clean_str(scope.get("channel_id"))
        or clean_str(scope.get("thread_id"))
        or clean_str(thread_id_hint)
    )
    if not channel_id:
        return None

    activity_mtime_iso = None
    if activity is not None:
        try:
            activity_mtime_iso = _format_epoch_iso(os.stat(activity_path).st_mtime)
        except OSError:
            pass

    return {
        "channel_id": channel_id,
        "parent_channel_id": clean_str(scope.get("parent_channel_id")),
        "project": clean_str(scope.get("project")) or clean_str(project_hint),
        "kind": "thread" if (kind_hint == "thread" or clean_str(scope.get("thread_id"))) else "channel",
        "ready_ok": bool(ready.get("ok")) if isinstance(ready, dict) else False,
        "scope_type": clean_str(scope.get("type")),
        "activity": activity if isinstance(activity, dict) else {},
        "activity_mtime": activity_mtime_iso,
        "context_pct": clean_pct(context.get("context_pct")) if isinstance(context, dict) else None,
    }


def read_launches(state_dir, errors):
    """Read ready.json, activity.json, context.json under router/launches."""
    launches_dir = os.path.join(os.fspath(state_dir), "router", "launches")
    if not os.path.isdir(launches_dir):
        errors.append("router/launches directory missing")
        return {}
    out = {}
    try:
        entries = sorted(os.listdir(launches_dir))
    except OSError as exc:
        errors.append(f"router/launches: {exc}")
        return {}

    for proj_name in entries:
        proj_dir = os.path.join(launches_dir, proj_name)
        if not os.path.isdir(proj_dir):
            continue
        chan_info = _load_launch_dir(proj_dir, proj_name, "channel", None, errors)
        if chan_info is not None:
            out[chan_info["channel_id"]] = chan_info
        threads_dir = os.path.join(proj_dir, "threads")
        if os.path.isdir(threads_dir):
            try:
                t_entries = sorted(os.listdir(threads_dir))
            except OSError as exc:
                errors.append(f"router/launches/{proj_name}/threads: {exc}")
                continue
            for t_name in t_entries:
                t_dir = os.path.join(threads_dir, t_name)
                if not os.path.isdir(t_dir):
                    continue
                t_info = _load_launch_dir(t_dir, proj_name, "thread", t_name, errors)
                if t_info is not None:
                    out[t_info["channel_id"]] = t_info
    return out


def derive_status(
    *,
    session,
    whose_turn=None,
    turn_running=False,
    activity_mtime=None,
    activity_paused=False,
    turn_outcome=None,
    last_ordinary_turn_outcome=None,
    now=None,
):
    """Derive a thread conversation's status (first match wins).

    Table (exact order):
      1. closed     : session == "closed"  (caller omits from output)
      2. stuck      : turn_running is True and activity_mtime older than 6 h
      3. working    : turn_running is True, or (whose_turn == "agent" and session in ("live", "booting"))
      4. unanswered : whose_turn == "agent", not turn_running, and session in ("stopped", "queued")
      5. failed     : whose_turn == "owner" and (turn_outcome == "failed" or last_ordinary_turn_outcome == "failed")
      6. paused     : activity.paused is True
      7. your-turn  : whose_turn == "owner"
      8. idle       : anything else (no input yet)
    """
    if session == "closed":
        return "closed"

    from datetime import datetime, timezone

    now_dt = now if isinstance(now, datetime) else datetime.now(timezone.utc)
    if turn_running:
        act_dt = parse_iso(activity_mtime)
        if act_dt is not None and (now_dt - act_dt).total_seconds() > STUCK_SECONDS:
            return "stuck"
        return "working"

    if whose_turn == "agent" and session in ("live", "booting"):
        return "working"

    if whose_turn == "agent" and session in ("stopped", "queued"):
        return "unanswered"

    if whose_turn == "owner" and (
        turn_outcome == "failed" or last_ordinary_turn_outcome == "failed"
    ):
        return "failed"

    if activity_paused:
        return "paused"

    if whose_turn == "owner":
        return "your-turn"

    return "idle"


def build_choices(threads):
    """Distinct resolved_provider / account / model / effort values with last-used timestamps."""
    providers = {}
    accounts = {}
    models = {}
    efforts = {}

    def bump(bucket, key, last_used, extra=None):
        if not key:
            return
        prev = bucket.get(key)
        prev_dt = parse_iso(prev["last_used_at"]) if prev else None
        cand_dt = parse_iso(last_used)
        if prev is None or (cand_dt is not None and (prev_dt is None or cand_dt > prev_dt)):
            entry = {"value": key, "last_used_at": last_used}
            if extra:
                entry.update(extra)
            bucket[key] = entry

    for t in threads.values():
        last_used = latest_iso(
            t.get("last_input_at"),
            t.get("turn_end_seen"),
            t.get("last_owner_activity_at"),
            t.get("created_at"),
        )
        prov = clean_str(t.get("resolved_provider"))
        acct = clean_str(t.get("resolved_account"))
        mod = clean_str(t.get("resolved_model"))
        eff = clean_str(t.get("resolved_effort"))
        bump(providers, prov, last_used)
        if acct:
            bump(accounts, (prov or "", acct), last_used, {"value": acct, "provider": prov})
        if mod:
            bump(models, (prov or "", mod), last_used, {"value": mod, "provider": prov})
        if eff:
            bump(efforts, (prov or "", eff), last_used, {"value": eff, "provider": prov})

    def sort_entries(bucket):
        items = list(bucket.values())
        items.sort(
            key=lambda e: (
                -(parse_iso(e["last_used_at"]).timestamp() if parse_iso(e["last_used_at"]) else -1.0),
                e.get("provider") or "",
                e["value"],
            )
        )
        return items

    return {
        "providers": sort_entries(providers),
        "accounts": sort_entries(accounts),
        "models": sort_entries(models),
        "efforts": sort_entries(efforts),
    }


def _map_session(thread_row, launch_info):
    if thread_row is not None:
        raw = clean_str(thread_row.get("state"))
        if raw in VALID_SESSIONS:
            return raw
        return "none"
    if launch_info is not None and launch_info.get("ready_ok"):
        return "live"
    return "none"


def build_state(state_dir=None, now=None, input_signature=None):
    """Collect read-only CCDM state into the AgentsPanel JSON structure."""
    from datetime import datetime, timezone

    state_root = os.fspath(state_dir) if state_dir is not None else DEFAULT_STATE_DIR
    now_dt = now if isinstance(now, datetime) else datetime.now(timezone.utc)
    errors = []

    if input_signature is None:
        input_signature = compute_input_signature(state_root)

    reminders_off = read_reminders_off(state_root, errors)
    threads_ok_before = len(errors)
    threads = read_threads(state_root, errors)
    threads_loaded = len(errors) == threads_ok_before
    launches = read_launches(state_root, errors)
    choices = build_choices(threads)

    all_ids = sorted(set(threads.keys()) | set(launches.keys()))
    conversations = []

    for cid in all_ids:
        t = threads.get(cid)
        l = launches.get(cid)
        act = (l or {}).get("activity") or {}

        kind = "thread" if (t is not None or (l is not None and l.get("kind") == "thread")) else "channel"
        # Skip orphan thread launch directories that no longer exist in threads.sqlite3
        if kind == "thread" and t is None and threads_loaded:
            continue
        project = (
            clean_str((t or {}).get("project"))
            or clean_str((l or {}).get("project"))
            or "unknown"
        )
        name = (
            clean_str((t or {}).get("name"))
            or (project if kind == "channel" else cid)
        )
        parent_channel_id = (
            clean_str((t or {}).get("parent_channel_id"))
            or clean_str((l or {}).get("parent_channel_id"))
        )
        session = _map_session(t, l)

        if kind == "channel":
            # Project channels: excluded from Agents panel lists; kept in state.json only so the
            # conversation strip can show context % when context.json exists.
            conversations.append({
                "channel_id": cid,
                "parent_channel_id": None,
                "project": project,
                "name": name,
                "kind": "channel",
                "provider": clean_str((l or {}).get("scope_type")),
                "account": None,
                "model": None,
                "effort": None,
                "session": session,
                "status": None,
                "waiting_since": None,
                "working_since": None,
                "turn_end_seen": None,
                "activity_mtime": (l or {}).get("activity_mtime"),
                "last_owner_activity_at": None,
                "context_pct": (l or {}).get("context_pct"),
                "queue_position": None,
                "stop_reason": None,
                "whose_turn": None,
            })
            continue

        # Thread conversation
        provider = (
            clean_str((t or {}).get("resolved_provider"))
            or clean_str((t or {}).get("provider"))
            or clean_str((l or {}).get("scope_type"))
        )
        account = (
            clean_str((t or {}).get("resolved_account"))
            or clean_str((t or {}).get("account"))
        )
        model = (
            clean_str((t or {}).get("resolved_model"))
            or clean_str((t or {}).get("model"))
        )
        effort = (
            clean_str((t or {}).get("resolved_effort"))
            or clean_str((t or {}).get("effort"))
        )

        whose_turn = clean_str((t or {}).get("whose_turn"))
        turn_running = bool(act.get("turn_running"))
        activity_paused = bool(act.get("paused"))
        activity_mtime = (l or {}).get("activity_mtime")
        turn_outcome = clean_str((t or {}).get("turn_outcome"))
        last_ordinary_turn_outcome = clean_str(act.get("last_ordinary_turn_outcome"))

        status = derive_status(
            session=session,
            whose_turn=whose_turn,
            turn_running=turn_running,
            activity_mtime=activity_mtime,
            activity_paused=activity_paused,
            turn_outcome=turn_outcome,
            last_ordinary_turn_outcome=last_ordinary_turn_outcome,
            now=now_dt,
        )
        if status == "closed":
            continue

        # waiting_since = turn_end_seen, else activity.last_ordinary_turn_end_at, else activity.last_turn_end_at.
        # working_since = last_input_at. Never use last_agent_reply_at.
        turn_end_seen = normalize_iso((t or {}).get("turn_end_seen"))
        waiting_since = (
            turn_end_seen
            or normalize_iso(act.get("last_ordinary_turn_end_at"))
            or normalize_iso(act.get("last_turn_end_at"))
        )
        working_since = normalize_iso((t or {}).get("last_input_at"))
        last_owner_activity_at = latest_iso(
            (t or {}).get("last_input_at"),
            (t or {}).get("last_owner_activity_at"),
        )
        queue_position = (
            clean_int((t or {}).get("queue_position"), 1)
            if session == "queued"
            else None
        )
        stop_reason = clean_str((t or {}).get("stop_reason")) if session == "stopped" else None

        conversations.append({
            "channel_id": cid,
            "parent_channel_id": parent_channel_id,
            "project": project,
            "name": name,
            "kind": "thread",
            "provider": provider,
            "account": account,
            "model": model,
            "effort": effort,
            "session": session,
            "status": status,
            "waiting_since": waiting_since,
            "working_since": working_since,
            "turn_end_seen": turn_end_seen,
            "activity_mtime": activity_mtime,
            "last_owner_activity_at": last_owner_activity_at,
            "context_pct": (l or {}).get("context_pct"),
            "queue_position": queue_position,
            "stop_reason": stop_reason,
            "whose_turn": whose_turn,
        })

    thread_rows = [c for c in conversations if c["kind"] == "thread"]
    counts = {
        "stuck": sum(1 for c in thread_rows if c["status"] == "stuck"),
        "working": sum(1 for c in thread_rows if c["status"] == "working"),
        "unanswered": sum(1 for c in thread_rows if c["status"] == "unanswered"),
        "failed": sum(1 for c in thread_rows if c["status"] == "failed"),
        "paused": sum(1 for c in thread_rows if c["status"] == "paused"),
        "your_turn": sum(1 for c in thread_rows if c["status"] == "your-turn"),
        "idle": sum(1 for c in thread_rows if c["status"] == "idle"),
        "live": sum(1 for c in thread_rows if c["session"] == "live"),
    }

    # Finding 5: never cache an input_signature when any read error occurred, so the next run rebuilds.
    return {
        "generated_at": format_iso(now_dt),
        "input_signature": None if errors else input_signature,
        "reminders_off": reminders_off,
        "conversations": conversations,
        "counts": counts,
        "choices": choices,
        "errors": errors,
    }


def write_json_atomic(path, data):
    """Write JSON atomically via temp file + os.replace in the target directory."""
    import json
    import tempfile

    out = os.fspath(path)
    parent = os.path.dirname(out) or "."
    os.makedirs(parent, exist_ok=True)
    stem = os.path.splitext(os.path.basename(out))[0]
    fd, tmp = tempfile.mkstemp(dir=parent, prefix=f".{stem}-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, separators=(",", ":"))
        os.replace(tmp, out)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _sig_path(out_path):
    return os.fspath(out_path) + ".sig"


def _read_sig_cache(out_path):
    """Read tiny plain-text skip cache: (sig, gen_epoch, has_working) or None. Zero json imports."""
    try:
        with open(_sig_path(out_path), "r", encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        if len(lines) < 3 or not lines[0]:
            return None
        return lines[0], float(lines[1]), lines[2] == "1"
    except (OSError, ValueError):
        return None


def _write_sig_cache(out_path, sig, gen_epoch, has_working):
    sp = _sig_path(out_path)
    tmp = sp + f".tmp.{os.getpid()}"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(f"{sig}\n{int(gen_epoch)}\n{1 if has_working else 0}\n")
        os.replace(tmp, sp)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _remove_sig_cache(out_path):
    try:
        os.unlink(_sig_path(out_path))
    except OSError:
        pass


def _read_existing_state(path):
    import json

    try:
        with open(os.fspath(path), "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def export_state(state_dir, out_path, now=None):
    """Run export with cheap plain-text skip cache. Returns ('skipped'|'heartbeat'|'written', data_or_None)."""
    now_epoch = _epoch_from_now(now)
    sig = compute_input_signature(state_dir)
    out = os.fspath(out_path)

    cached = _read_sig_cache(out)
    if cached is not None and os.path.isfile(out):
        saved_sig, gen_epoch, has_working = cached
        if saved_sig == sig and not has_working:
            age = now_epoch - gen_epoch
            if 0 <= age < HEARTBEAT_SECONDS:
                return "skipped", None
            existing = _read_existing_state(out)
            if existing is not None and existing.get("input_signature") == sig and not existing.get("errors"):
                existing["generated_at"] = _format_epoch_iso(now_epoch)
                write_json_atomic(out, existing)
                _write_sig_cache(out, sig, now_epoch, False)
                return "heartbeat", existing

    from datetime import datetime, timezone

    now_dt = now if isinstance(now, datetime) else datetime.fromtimestamp(now_epoch, tz=timezone.utc)
    data = build_state(state_dir=state_dir, now=now_dt, input_signature=sig)
    write_json_atomic(out, data)
    if data.get("errors"):
        _remove_sig_cache(out)
    else:
        has_working = any(
            isinstance(c, dict) and c.get("status") == "working"
            for c in (data.get("conversations") or [])
        )
        _write_sig_cache(out, sig, now_epoch, has_working)
    return "written", data


def _log_error_line(message):
    """Write one short error line to stderr, capping redirected file size at MAX_ERR_LOG_BYTES."""
    try:
        st = os.fstat(2)
        # Regular file check (S_IFMT == 0o170000, S_IFREG == 0o100000) without importing stat
        if (st.st_mode & 0o170000) == 0o100000 and st.st_size >= MAX_ERR_LOG_BYTES:
            os.ftruncate(2, 0)
            os.lseek(2, 0, os.SEEK_SET)
    except OSError:
        pass
    try:
        sys.stderr.write(f"ccdm_state: {message}\n")
    except OSError:
        pass


def main():
    state_dir = os.environ.get("CCDM_STATE_DIR") or DEFAULT_STATE_DIR
    out_path = os.environ.get("AGENTS_OUT") or DEFAULT_OUT
    try:
        export_state(state_dir=state_dir, out_path=out_path)
    except Exception as exc:
        _log_error_line(f"{type(exc).__name__}: {exc}")


if __name__ == "__main__":
    main()
