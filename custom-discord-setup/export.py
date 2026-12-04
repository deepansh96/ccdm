#!/usr/bin/env python3
"""Export the newest CCDM usage snapshot (plus 24h of history per card and cached
Usage Report extras) as JSON for the UsagePanel BetterDiscord plugin.
Read-only on the history database."""
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

DB = Path(os.environ.get("BD_USAGE_DB") or (Path.home() / "Library/Application Support/CCDM/usage-stats/history.sqlite3"))
OUT = Path(os.environ.get("BD_USAGE_OUT") or (Path(__file__).resolve().parent / "usage.json"))
POSTER = (
    (Path(os.environ["BD_USAGE_POSTER"]) if os.environ["BD_USAGE_POSTER"].strip() else None)
    if "BD_USAGE_POSTER" in os.environ
    else Path(__file__).resolve().parent.parent / "scripts" / "usage-stats-poster.py"
)
HISTORY_SLOTS = 144      # 24h of 10-minute snapshots
STEP = 3                 # keep every 3rd -> one point per 30 minutes
REPORT_TTL_SECONDS = 600 # re-run poster --dry-run at most once every 10 minutes
POSTER_TIMEOUT_SECONDS = 60
LOCK_STALE_SECONDS = 120

SECTION_PROVIDERS = {
    "claude code": "claude",
    "claude": "claude",
    "codex": "codex",
    "antigravity": "antigravity",
}

_SECTION_RE = re.compile(r"^##\s+(.+?)\s*$")
_CONT_RE = re.compile(r"\s*\(cont\.\)\s*$", re.I)
_ACCOUNT_RE = re.compile(r"^\*\*(.+?)\*\*(?:\s*\((.+?)\))?\s*$")
_DRY_RUN_RE = re.compile(r"^\(dry run:.*\)$", re.I)
_BALANCE_BAR_RE = re.compile(
    r"^Balance:\s*`\[[#.]+\]`\s*\*\*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*(\d+(?:\.\d+)?)%\s*left)?\*\*(?:\s*·\s*(.+))?$"
)
_LIMIT_BAR_RE = re.compile(r"^([^:]+):\s*`\[[#.]+\]`\s*\*\*(\d+(?:\.\d+)?)%\*\*(?:\s+resets in\s+(.+))?$")
_CLAUDE_RESETS_RE = re.compile(r"^Resets:\s*(.+)$")
_CLAUDE_RESET_PART_RE = re.compile(r"^(?:\*\*)?(\d+)(?:\*\*)?\s+([^(]+?)(?:\s*\(\s*use within\s+([^)]+?)\s*\))?\s*$")
_CODEX_RESETS_RE = re.compile(
    r"^Full resets available:\s*(?:\*\*)?(\d+)(?:\*\*)?(?:\s*\(?\s*use within\s+([^)]+?)\s*\)?)?\s*$"
)
_EXTRA_USAGE_RE = re.compile(r"^Extra usage:\s*(.+)$")
_CREDITS_RE = re.compile(r"^Credits:\s*(.+)$")
_NOTE_RE = re.compile(r"^\*([^*].*?)\*$")
_KV_RE = re.compile(r"^([A-Za-z][A-Za-z0-9 /_-]{0,30}):\s+(.+)$")
_DURATION_PART_RE = re.compile(r"(\d+)\s*([dhm])", re.I)
_BOLD_RE = re.compile(r"\*\*(.+?)\*\*")
_ITALIC_RE = re.compile(r"(?<!\*)\*([^*]+?)\*(?!\*)")
_CODE_RE = re.compile(r"`([^`]+)`")
_PAREN_GROUP_RE = re.compile(r"\(([^()]+)\)\s*$")


def key(card):
    return f"{card.get('provider')}|{card.get('account')}|{card.get('window')}"


def _balance(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = float(value)
    return value if math.isfinite(value) and value >= 0 else None


def credit_usage(latest):
    """Credits used per trailing window, per card that has a credit balance.

    Same rule as the usage poster: sum the balance decreases between consecutive
    snapshots (increases are top-ups and are ignored), starting from the last
    snapshot at or before the window start, for the same credits account only.
    A window without a baseline within 6 hours of its start is left as None.
    """
    wanted = {key(c): c for c in latest.get("cards", []) if _balance(c.get("credits_balance")) is not None}
    if not wanted:
        return {}
    now = parse_time(latest.get("generated_at")) or datetime.now(timezone.utc)
    since = (now - timedelta(days=7, hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ")
    con = sqlite3.connect(f"file:{quote(str(DB), safe='/:')}?mode=ro", uri=True, timeout=10)
    rows = con.execute(
        "SELECT slot_utc, payload_json FROM snapshots WHERE slot_utc >= ? ORDER BY slot_utc", (since,)
    ).fetchall()
    con.close()
    points = {k: [] for k in wanted}
    for slot, payload in rows:
        when = parse_time(slot)
        if when is None:
            continue
        try:
            cards = json.loads(payload).get("cards", [])
        except ValueError:
            continue
        for card in cards:
            k = key(card)
            balance = _balance(card.get("credits_balance"))
            if k in wanted and balance is not None and card.get("credits_account") == wanted[k].get("credits_account"):
                points[k].append((when, balance))
    result = {}
    for k, series in points.items():
        used = {}
        for label, length in (("24h", timedelta(hours=24)), ("7d", timedelta(days=7))):
            start = now - length
            baseline = [p for p in series if p[0] <= start][-1:]
            if not baseline or baseline[0][0] < start - timedelta(hours=6):
                used[label] = None
                continue
            values = [v for _, v in baseline + [p for p in series if start < p[0] <= now]]
            used[label] = round(sum(max(0.0, a - b) for a, b in zip(values, values[1:])), 1)
        result[k] = used
    return result


def parse_time(text):
    try:
        return datetime.strptime(str(text)[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _num(text):
    value = float(text)
    return int(value) if value.is_integer() else round(value, 1)


def strip_markdown(text):
    text = _BOLD_RE.sub(r"\1", text)
    text = _ITALIC_RE.sub(r"\1", text)
    text = _CODE_RE.sub(r"\1", text)
    return text.strip()


def parse_duration_seconds(text):
    if not text or not isinstance(text, str):
        return None
    cleaned = text.strip().lower()
    if cleaned in ("now", "<1m"):
        return 0
    parts = _DURATION_PART_RE.findall(cleaned)
    if not parts:
        return None
    total = 0
    for amount, unit in parts:
        n = int(amount)
        u = unit.lower()
        if u == "d":
            total += n * 86400
        elif u == "h":
            total += n * 3600
        elif u == "m":
            total += n * 60
    return total


def compute_deadline(fetched_dt, use_within):
    if fetched_dt is None or not use_within:
        return None
    secs = parse_duration_seconds(use_within)
    if secs is None:
        return None
    return (fetched_dt + timedelta(seconds=secs)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _normalize_fetched(fetched_at):
    if isinstance(fetched_at, datetime):
        if fetched_at.tzinfo is None:
            return fetched_at.replace(tzinfo=timezone.utc)
        return fetched_at.astimezone(timezone.utc)
    if isinstance(fetched_at, str):
        parsed = parse_time(fetched_at)
        if parsed is not None:
            return parsed
    return datetime.now(timezone.utc)


def _provider_from_section(title):
    base = _CONT_RE.sub("", title).strip().lower()
    return SECTION_PROVIDERS.get(base, base or "other")


def parse_report(text, fetched_at=None):
    """Parse usage-stats-poster --dry-run stdout into a structured dict.

    Tolerant of unknown lines, missing sections, and extra formatting.
    """
    fetched_dt = _normalize_fetched(fetched_at)
    fetched_iso = fetched_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    accounts = []
    by_key = {}
    provider = "other"
    current = None

    for raw in str(text or "").splitlines():
        line = raw.strip()
        if not line or _DRY_RUN_RE.match(line):
            continue
        sec = _SECTION_RE.match(line)
        if sec:
            provider = _provider_from_section(sec.group(1))
            current = None
            continue
        acct = _ACCOUNT_RE.match(line)
        if acct:
            name = acct.group(1).strip()
            plan = acct.group(2).strip() if acct.group(2) else None
            acct_key = (provider, name)
            entry = by_key.get(acct_key)
            if entry is None:
                entry = {"provider": provider, "account": name, "plan": plan, "resets": [], "lines": []}
                by_key[acct_key] = entry
                accounts.append(entry)
            elif plan and not entry["plan"]:
                entry["plan"] = plan
            current = entry
            continue
        if current is None:
            continue

        # 1. Balance bar (DeepSeek with reference budget)
        m = _BALANCE_BAR_RE.match(line)
        if m:
            used_pct = _num(m.group(1))
            left_pct = _num(m.group(2)) if m.group(2) else round(max(0.0, 100.0 - float(used_pct)), 1)
            if isinstance(left_pct, float) and left_pct.is_integer():
                left_pct = int(left_pct)
            detail = strip_markdown(m.group(3)) if m.group(3) else None
            val_parts = [f"{m.group(1)}% used"]
            if m.group(2):
                val_parts.append(f"{m.group(2)}% left")
            if detail:
                val_parts.append(detail)
            value = " · ".join(val_parts)
            current["lines"].append({
                "kind": "balance",
                "label": "Balance",
                "used_percent": used_pct,
                "left_percent": left_pct,
                "detail": detail,
                "value": value,
                "text": f"Balance: {value}",
            })
            continue

        # 2. Limit bar line
        m = _LIMIT_BAR_RE.match(line)
        if m:
            label = m.group(1).strip()
            used_pct = _num(m.group(2))
            resets_in = m.group(3).strip() if m.group(3) else None
            txt = f"{label}: {m.group(2)}%" + (f" · resets in {resets_in}" if resets_in else "")
            current["lines"].append({
                "kind": "limit",
                "label": label,
                "used_percent": used_pct,
                "resets_in": resets_in,
                "text": txt,
            })
            continue

        # 3. Claude resets line (supports 0 available and multiple groups on one line)
        m = _CLAUDE_RESETS_RE.match(line)
        if m:
            parts = [p.strip() for p in re.split(r"\s*·\s*", m.group(1)) if p.strip()]
            parsed_resets = []
            ok = bool(parts)
            for part in parts:
                pm = _CLAUDE_RESET_PART_RE.match(part)
                if not pm:
                    ok = False
                    break
                count = int(pm.group(1))
                kind = pm.group(2).strip()
                use_within = pm.group(3).strip() if pm.group(3) else None
                parsed_resets.append({
                    "count": count,
                    "kind": kind,
                    "use_within": use_within,
                    "deadline_at": compute_deadline(fetched_dt, use_within),
                })
            if ok:
                current["resets"].extend(parsed_resets)
            else:
                current["lines"].append({"kind": "text", "text": strip_markdown(line)})
            continue

        # 4. Codex resets line
        m = _CODEX_RESETS_RE.match(line)
        if m:
            count = int(m.group(1))
            use_within = m.group(2).strip() if m.group(2) else None
            current["resets"].append({
                "count": count,
                "kind": "full",
                "use_within": use_within,
                "deadline_at": compute_deadline(fetched_dt, use_within),
            })
            continue

        # 5. Extra usage line
        m = _EXTRA_USAGE_RE.match(line)
        if m:
            val = strip_markdown(m.group(1))
            current["lines"].append({
                "kind": "extra_usage",
                "label": "Extra usage",
                "value": val,
                "text": f"Extra usage: {val}",
            })
            continue

        # 6. Credits line
        m = _CREDITS_RE.match(line)
        if m:
            val = strip_markdown(m.group(1))
            current["lines"].append({
                "kind": "credits",
                "label": "Credits",
                "value": val,
                "text": f"Credits: {val}",
            })
            continue

        # 7. Italic note line
        m = _NOTE_RE.match(line)
        if m:
            current["lines"].append({"kind": "note", "text": strip_markdown(m.group(1))})
            continue

        # 8. Key / value line
        m = _KV_RE.match(line)
        if m:
            label = m.group(1).strip()
            val = strip_markdown(m.group(2))
            current["lines"].append({
                "kind": "kv",
                "label": label,
                "value": val,
                "text": f"{label}: {val}",
            })
            continue

        # 9. Unknown line kept as plain text
        current["lines"].append({"kind": "text", "text": strip_markdown(line)})

    return {"fetched_at": fetched_iso, "accounts": accounts}


def filter_report_for_cards(report, cards):
    """Deduplicate report lines against existing CCDM cards and resolve Antigravity model groups."""
    if not isinstance(report, dict) or not isinstance(report.get("accounts"), list):
        return None
    card_accounts = set()
    available_card_accounts = set()
    card_has_credits = set()
    agy_group_accounts = {}
    for card in cards or []:
        if not isinstance(card, dict):
            continue
        prov = card.get("provider")
        acct = card.get("account")
        if prov and acct:
            card_accounts.add((prov, acct))
            if card.get("available"):
                available_card_accounts.add((prov, acct))
            if _balance(card.get("credits_balance")) is not None:
                card_has_credits.add((prov, acct))
            if prov == "antigravity":
                win = str(card.get("window") or "")
                gm = _PAREN_GROUP_RE.search(win)
                if gm:
                    gkey = gm.group(1).strip().lower()
                    lst = agy_group_accounts.setdefault(gkey, [])
                    if acct not in lst:
                        lst.append(acct)

    merged = []
    by_key = {}
    for entry in report["accounts"]:
        if not isinstance(entry, dict):
            continue
        prov = entry.get("provider") or "other"
        acct = entry.get("account") or ""
        if not acct:
            continue
        has_card = (prov, acct) in card_accounts
        target_acct = acct

        if prov == "antigravity" and not has_card:
            if " · " in acct:
                head, _ = acct.split(" · ", 1)
                if (prov, head.strip()) in card_accounts:
                    target_acct = head.strip()
                    has_card = True
            elif acct.lower() in agy_group_accounts:
                matched = agy_group_accounts[acct.lower()]
                target_acct = matched[0]
                has_card = True

        has_available_card = (prov, target_acct) in available_card_accounts
        has_credits = (prov, target_acct) in card_has_credits
        lines = []
        for line in entry.get("lines") or []:
            if not isinstance(line, dict):
                continue
            kind = line.get("kind")
            if kind == "limit" and has_available_card:
                continue
            if kind == "credits" and has_credits:
                continue
            lines.append(dict(line))

        resets = [dict(r) for r in (entry.get("resets") or []) if isinstance(r, dict)]
        plan = entry.get("plan") or None

        # Matched accounts with nothing extra beyond their card limits add no value.
        if has_card and not plan and not resets and not lines:
            continue

        key_pair = (prov, target_acct)
        existing = by_key.get(key_pair)
        if existing is None:
            existing = {
                "provider": prov,
                "account": target_acct,
                "plan": plan,
                "resets": resets,
                "lines": lines,
            }
            by_key[key_pair] = existing
            merged.append(existing)
        else:
            if plan and not existing["plan"]:
                existing["plan"] = plan
            existing["resets"].extend(resets)
            seen_texts = {l.get("text") for l in existing["lines"] if l.get("text")}
            for line in lines:
                t = line.get("text")
                if not t or t not in seen_texts:
                    existing["lines"].append(line)
                    if t:
                        seen_texts.add(t)

    return {"fetched_at": report.get("fetched_at"), "accounts": merged}


def write_json_atomic(path, data):
    path = Path(path)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.stem}-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_report_cache(cache_path):
    try:
        raw = json.loads(Path(cache_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("accounts"), list) or not raw.get("fetched_at"):
        return None
    return raw


def is_cache_fresh(cache, now=None, ttl=REPORT_TTL_SECONDS):
    if not isinstance(cache, dict):
        return False
    fetched = parse_time(cache.get("fetched_at"))
    if fetched is None:
        return False
    now_dt = _normalize_fetched(now)
    age = (now_dt - fetched).total_seconds()
    return 0 <= age < ttl


def acquire_lock(lock_path, stale_after=LOCK_STALE_SECONDS, now_ts=None):
    lock_path = Path(lock_path)
    now_ts = time.time() if now_ts is None else float(now_ts)
    for _ in range(2):
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            try:
                age = now_ts - lock_path.stat().st_mtime
            except OSError:
                continue
            if age < stale_after:
                return False
            try:
                lock_path.unlink()
            except OSError:
                return False
            continue
        except OSError:
            return False
        try:
            os.write(fd, f"{os.getpid()}\n{now_ts}\n".encode("ascii"))
        finally:
            os.close(fd)
        return True
    return False


def release_lock(lock_path):
    try:
        Path(lock_path).unlink()
    except OSError:
        pass


def poster_env(base_env=None):
    env = dict(os.environ if base_env is None else base_env)
    home = env.get("HOME") or str(Path.home())
    env["HOME"] = home
    extra = [
        str(Path(home) / ".local" / "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ]
    existing = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    merged = []
    for p in extra + existing:
        if p not in merged:
            merged.append(p)
    env["PATH"] = os.pathsep.join(merged)
    return env


def run_poster(poster_path, timeout=POSTER_TIMEOUT_SECONDS, runner=None):
    cmd = [sys.executable, "-B", str(poster_path), "--dry-run"]
    env = poster_env()
    if runner is not None:
        return runner(cmd, timeout=timeout, env=env)
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
            stdin=subprocess.DEVNULL,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout


def _read_attempt_ts(attempt_path):
    try:
        return float(Path(attempt_path).read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _write_attempt_ts(attempt_path, ts):
    path = Path(attempt_path)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.stem}-", suffix=".attempt")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(f"{float(ts):.6f}\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _is_backoff_active(attempt_path, now_ts, fail_backoff):
    if not fail_backoff or fail_backoff <= 0:
        return False
    last_ts = _read_attempt_ts(attempt_path)
    if last_ts is None:
        return False
    age = now_ts - last_ts
    return 0 <= age < fail_backoff


def fetch_report(
    cache_path,
    poster_path,
    lock_path=None,
    now=None,
    ttl=REPORT_TTL_SECONDS,
    timeout=POSTER_TIMEOUT_SECONDS,
    lock_stale=LOCK_STALE_SECONDS,
    runner=None,
    fail_backoff=0,
    attempt_path=None,
):
    """Return cached or freshly fetched report dict, never raising on poster errors."""
    cache_path = Path(cache_path)
    lock_path = Path(lock_path) if lock_path else cache_path.with_suffix(".lock")
    attempt_path = Path(attempt_path) if attempt_path else cache_path.with_suffix(".attempt")
    cached = read_report_cache(cache_path)
    if poster_path is None or not Path(poster_path).is_file():
        return cached
    if is_cache_fresh(cached, now=now, ttl=ttl):
        return cached
    now_dt = _normalize_fetched(now)
    now_ts = now_dt.timestamp()
    if _is_backoff_active(attempt_path, now_ts, fail_backoff):
        return cached
    if not acquire_lock(lock_path, stale_after=lock_stale):
        return cached
    try:
        # Re-read in case a previous holder just updated the cache or attempt marker.
        latest_cached = read_report_cache(cache_path)
        if is_cache_fresh(latest_cached, now=now, ttl=ttl):
            return latest_cached
        if _is_backoff_active(attempt_path, now_ts, fail_backoff):
            return latest_cached or cached
        if fail_backoff and fail_backoff > 0:
            try:
                _write_attempt_ts(attempt_path, now_ts)
            except OSError:
                pass
        output = run_poster(poster_path, timeout=timeout, runner=runner)
        if fail_backoff and fail_backoff > 0:
            try:
                _write_attempt_ts(attempt_path, _normalize_fetched(now).timestamp())
            except OSError:
                pass
        if not output:
            return latest_cached or cached
        fetched_dt = _normalize_fetched(now)
        parsed = parse_report(output, fetched_at=fetched_dt)
        if not parsed.get("accounts"):
            return latest_cached or cached
        try:
            write_json_atomic(cache_path, parsed)
        except OSError:
            pass
        return parsed
    finally:
        release_lock(lock_path)


def main():
    con = sqlite3.connect(f"file:{quote(str(DB), safe='/:')}?mode=ro", uri=True, timeout=10)
    rows = con.execute(
        "SELECT slot_utc, payload_json FROM snapshots ORDER BY slot_utc DESC LIMIT ?", (HISTORY_SLOTS,)
    ).fetchall()
    con.close()
    if not rows:
        sys.exit("no snapshots")
    latest = json.loads(rows[0][1])
    history = {}
    for slot, payload in reversed(rows[::STEP]):
        try:
            cards = json.loads(payload).get("cards", [])
        except ValueError:
            continue
        for card in cards:
            value = card.get("used_percent")
            if isinstance(value, (int, float)):
                history.setdefault(key(card), []).append(round(float(value), 1))
    credits_used = credit_usage(latest)
    cards = []
    for card in latest.get("cards", []):
        cards.append({
            "provider": card.get("provider"),
            "account": card.get("account"),
            "window": card.get("window"),
            "available": bool(card.get("available")),
            "used_percent": card.get("used_percent"),
            "resets_at": card.get("resets_at"),
            "reason": card.get("reason"),
            "credits_balance": card.get("credits_balance"),
            "credits_used": credits_used.get(key(card)),
            "history": history.get(key(card), []),
        })

    cache_path = OUT.parent / "usage-report.json"
    lock_path = OUT.parent / "usage-report.lock"
    cached = read_report_cache(cache_path)

    data = {"generated_at": latest.get("generated_at"), "cards": cards}
    if cached:
        filtered = filter_report_for_cards(cached, cards)
        if filtered:
            data["report"] = filtered
    write_json_atomic(OUT, data)

    # Refresh the slow poster cache only when stale; usage.json is already written above.
    if POSTER is not None and POSTER.is_file() and not is_cache_fresh(cached):
        fresh = fetch_report(cache_path, POSTER, lock_path=lock_path, fail_backoff=REPORT_TTL_SECONDS)
        if fresh and fresh.get("fetched_at") != (cached or {}).get("fetched_at"):
            filtered = filter_report_for_cards(fresh, cards)
            if filtered:
                data["report"] = filtered
                write_json_atomic(OUT, data)


if __name__ == "__main__":
    main()
