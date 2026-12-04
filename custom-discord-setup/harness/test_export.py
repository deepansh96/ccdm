#!/usr/bin/env python3
"""Unit tests for export.py report parsing, card filtering, and cache/lock logic.
Runs with plain stdlib python3 (including /usr/bin/python3 -I)."""
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

import export  # noqa: E402

DRYRUN_FIXTURE = """\
## Claude Code
**claude-main** (Claude Max)
7-Day (all): `[#####..........]` **34%**  resets in 4d 8h
7-Day (Sonnet): `[###............]` **19%**  resets in 4d 8h
Resets: **1** Sonnet (use within 98d 17h)

**claude-team** (Claude Team)
5-Hour: `[###########....]` **74%**  resets in 1h 34m
7-Day (all): `[#######........]` **48%**  resets in 4d 5h
7-Day (Sonnet): `[######.........]` **39%**  resets in 4d 5h
Extra usage: **$20.00** spent
Resets: **1** general (use within 10d 7h)

**claude-work** (Claude Max)
7-Day (all): `[###............]` **23%**  resets in 4d 22h
7-Day (Sonnet): `[#..............]` **9%**  resets in 4d 22h
Resets: **1** general (use within 10d 7h)

**claude-work-2** (Claude Max)
5-Hour: `[###............]` **20%**  resets in 3h 54m
7-Day (all): `[##########.....]` **68%**  resets in 19h 24m
7-Day (Sonnet): `[#########......]` **57%**  resets in 19h 24m

**claude-unused-api** (API key)
*No local usage this month*

## Claude Code (cont.)
**claude-work-api** (API key, local estimate)
Today: **$0.0000** · 1 request
This month: **$4.20** · 100 requests
Tokens: 200 in · 50.0k out
Cache: 5.00M read · 200.0k write
Models: opus-4-5 (80), sonnet-4-5 (15), haiku-4-5 (5)
*Only Claude Code usage recorded on this Mac*

**claude-main-api** (API key, local estimate)
Today: **$0.0000** · 1 request
This month: **$12.50** · 150 requests
Tokens: 300 in · 400.0k out
Cache: 25.00M read · 1.00M write
Models: sonnet-4-5 (140), <synthetic> (5), opus-4-5 (5)
*Only Claude Code usage recorded on this Mac*

## Codex
**codex-pro** (Pro)
Weekly: `[######.........]` **38%**  resets in 6d 16h
Credits: **1,250** left · used 180 in 24h · 940 in 7d
Full resets available: **2**  use within 12d 8h

**codex-api**
*Live rate limits unavailable; no recent usage data*

**codex-alt**
*Live rate limits unavailable; no recent usage data*

**deepseek** (API)
Balance: `[#######........]` **46% used · 54% left** · $23.00 of $50.00 ref
Paid: $23.00 · Granted: $0.00
This month: **12.40M tokens** · 14 sessions · partial
Tokens: in 11.80M · out 0.60M · cached 10.20M
*Balance: whole account · Usage: local Codex*

## Antigravity
**Gemini Models**
5-Hour: `[#..............]` **7%**  resets in 1h 43m
Weekly: `[...............]` **3%**  resets in 6d 15h

**Claude and GPT models**
5-Hour: `[...............]` **0%**
Weekly: `[...............]` **0%**

(dry run: nothing was posted or recorded)
"""

SAMPLE_CARDS = json.loads((REPO / "usage.sample.json").read_text(encoding="utf-8"))["cards"]


def _load_dryrun():
    env_path = os.environ.get("POSTER_DRYRUN_PATH")
    if env_path and Path(env_path).is_file():
        return Path(env_path).read_text(encoding="utf-8")
    return DRYRUN_FIXTURE


class ParseReportTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 11, 30, 14, 0, 0, tzinfo=timezone.utc)

    def test_parses_sample_dryrun_sections_and_cont_merge(self):
        parsed = export.parse_report(_load_dryrun(), fetched_at=self.now)
        self.assertEqual(parsed["fetched_at"], "2026-11-30T14:00:00Z")
        by_key = {(a["provider"], a["account"]): a for a in parsed["accounts"]}

        # Claude Code (cont.) merges into provider "claude"
        self.assertIn(("claude", "claude-main"), by_key)
        self.assertIn(("claude", "claude-work-api"), by_key)
        self.assertIn(("claude", "claude-main-api"), by_key)
        self.assertEqual(by_key[("claude", "claude-main")]["plan"], "Claude Max")
        self.assertEqual(by_key[("claude", "claude-team")]["plan"], "Claude Team")
        self.assertEqual(by_key[("claude", "claude-work-api")]["plan"], "API key, local estimate")

        # Claude resets + deadline computation
        p_resets = by_key[("claude", "claude-main")]["resets"]
        self.assertEqual(len(p_resets), 1)
        self.assertEqual(p_resets[0]["count"], 1)
        self.assertEqual(p_resets[0]["kind"], "Sonnet")
        self.assertEqual(p_resets[0]["use_within"], "98d 17h")
        self.assertEqual(p_resets[0]["deadline_at"], "2027-03-09T07:00:00Z")

        af = by_key[("claude", "claude-team")]
        self.assertEqual(af["resets"][0]["count"], 1)
        self.assertEqual(af["resets"][0]["kind"], "general")
        self.assertEqual(af["resets"][0]["deadline_at"], "2026-12-10T21:00:00Z")
        extra_lines = [l for l in af["lines"] if l["kind"] == "extra_usage"]
        self.assertEqual(len(extra_lines), 1)
        self.assertEqual(extra_lines[0]["value"], "$20.00 spent")

        # Codex resets + credits
        codex = by_key[("codex", "codex-pro")]
        self.assertEqual(codex["plan"], "Pro")
        self.assertEqual(codex["resets"], [{
            "count": 2,
            "kind": "full",
            "use_within": "12d 8h",
            "deadline_at": "2026-12-12T22:00:00Z",
        }])
        self.assertTrue(any(l["kind"] == "credits" for l in codex["lines"]))

        # DeepSeek balance bar + kv + note
        ds = by_key[("codex", "deepseek")]
        self.assertEqual(ds["plan"], "API")
        bal = [l for l in ds["lines"] if l["kind"] == "balance"]
        self.assertEqual(len(bal), 1)
        self.assertEqual(bal[0]["used_percent"], 46)
        self.assertEqual(bal[0]["left_percent"], 54)
        self.assertEqual(bal[0]["detail"], "$23.00 of $50.00 ref")
        self.assertTrue(any(l["kind"] == "note" and "local Codex" in l["text"] for l in ds["lines"]))

        # Dry-run footer ignored
        for acct in parsed["accounts"]:
            for line in acct["lines"]:
                self.assertNotIn("dry run", line.get("text", "").lower())

    def test_zero_resets_and_multi_group_resets(self):
        text = """\
## Claude Code
**acct-zero** (Claude Pro)
Resets: **0** available

**acct-multi** (Claude Max)
Resets: **1** general (use within 3d) · **2** Sonnet (use within 9d)

## Codex
**codex-zero** (Plus)
Full resets available: **0**
"""
        parsed = export.parse_report(text, fetched_at=self.now)
        by_name = {a["account"]: a for a in parsed["accounts"]}

        self.assertEqual(by_name["acct-zero"]["resets"], [{
            "count": 0, "kind": "available", "use_within": None, "deadline_at": None,
        }])
        self.assertEqual(by_name["acct-multi"]["resets"], [
            {"count": 1, "kind": "general", "use_within": "3d", "deadline_at": "2026-12-03T14:00:00Z"},
            {"count": 2, "kind": "Sonnet", "use_within": "9d", "deadline_at": "2026-12-09T14:00:00Z"},
        ])
        self.assertEqual(by_name["codex-zero"]["resets"], [{
            "count": 0, "kind": "full", "use_within": None, "deadline_at": None,
        }])

    def test_missing_section_unknown_lines_and_garbage(self):
        text = """\
**orphan-acct** (Trial)
Something brand new without a colon
*An italic note*
"""
        parsed = export.parse_report(text, fetched_at=self.now)
        self.assertEqual(len(parsed["accounts"]), 1)
        acct = parsed["accounts"][0]
        self.assertEqual(acct["provider"], "other")
        self.assertEqual(acct["account"], "orphan-acct")
        self.assertEqual(acct["lines"][0], {"kind": "text", "text": "Something brand new without a colon"})
        self.assertEqual(acct["lines"][1], {"kind": "note", "text": "An italic note"})

        garbage = export.parse_report("not a report\njust random text\n(dry run: nothing)\n", fetched_at=self.now)
        self.assertEqual(garbage["accounts"], [])

    def test_filter_report_for_cards_deduplicates_limits_credits_and_antigravity(self):
        parsed = export.parse_report(_load_dryrun(), fetched_at=self.now)
        filtered = export.filter_report_for_cards(parsed, SAMPLE_CARDS)
        by_key = {(a["provider"], a["account"]): a for a in filtered["accounts"]}

        # Limit lines stripped from card-backed accounts
        self.assertEqual(by_key[("claude", "claude-main")]["lines"], [])
        self.assertEqual([l["kind"] for l in by_key[("claude", "claude-team")]["lines"]], ["extra_usage"])
        # Credits line stripped for codex-pro because its card has credits_balance
        self.assertEqual(by_key[("codex", "codex-pro")]["lines"], [])
        # Report-only accounts kept intact
        self.assertIn(("claude", "claude-unused-api"), by_key)
        self.assertIn(("claude", "claude-work-api"), by_key)
        self.assertIn(("claude", "claude-main-api"), by_key)
        self.assertIn(("codex", "deepseek"), by_key)
        # Antigravity model-group blocks matched to cards, not turned into fake report-only accounts
        self.assertNotIn(("antigravity", "Gemini Models"), by_key)
        self.assertNotIn(("antigravity", "Claude and GPT models"), by_key)

    def test_filter_keeps_limit_and_credits_when_no_card_matches(self):
        text = """\
## Codex
**unmatched-codex** (Plus)
Weekly: `[######.........]` **40%**  resets in 2d 1h
Credits: **500** left

## Antigravity
**agy-primary · Gemini Models**
5-Hour: `[#..............]` **7%**  resets in 1h 43m
Bonus: **2** boosts
"""
        parsed = export.parse_report(text, fetched_at=self.now)
        filtered = export.filter_report_for_cards(parsed, SAMPLE_CARDS)
        by_key = {(a["provider"], a["account"]): a for a in filtered["accounts"]}

        unmatched = by_key[("codex", "unmatched-codex")]
        self.assertEqual([l["kind"] for l in unmatched["lines"]], ["limit", "credits"])

        agy = by_key[("antigravity", "agy-primary")]
        self.assertEqual([l["kind"] for l in agy["lines"]], ["kv"])
        self.assertEqual(agy["lines"][0]["label"], "Bonus")


class CacheAndLockTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.cache_path = self.dir / "usage-report.json"
        self.lock_path = self.dir / "usage-report.lock"
        self.poster_path = self.dir / "fake-poster.py"
        self.poster_path.write_text("#!/usr/bin/env python3\n", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def test_fresh_cache_skips_subprocess(self):
        now = datetime(2026, 11, 30, 14, 5, 0, tzinfo=timezone.utc)
        existing = export.parse_report(DRYRUN_FIXTURE, fetched_at=datetime(2026, 11, 30, 14, 0, 0, tzinfo=timezone.utc))
        export.write_json_atomic(self.cache_path, existing)

        calls = []

        def runner(cmd, timeout, env):
            calls.append(cmd)
            return DRYRUN_FIXTURE

        result = export.fetch_report(self.cache_path, self.poster_path, lock_path=self.lock_path, now=now, ttl=600, runner=runner)
        self.assertEqual(calls, [])
        self.assertEqual(result["fetched_at"], "2026-11-30T14:00:00Z")

    def test_stale_cache_refreshes_and_failure_keeps_old_cache(self):
        old_time = datetime(2026, 11, 30, 13, 0, 0, tzinfo=timezone.utc)
        old = export.parse_report(DRYRUN_FIXTURE, fetched_at=old_time)
        export.write_json_atomic(self.cache_path, old)
        now = datetime(2026, 11, 30, 14, 0, 0, tzinfo=timezone.utc)

        # 1. Failure (runner returns None) -> old cache kept
        calls = []

        def fail_runner(cmd, timeout, env):
            calls.append(cmd)
            return None

        res = export.fetch_report(self.cache_path, self.poster_path, lock_path=self.lock_path, now=now, ttl=600, runner=fail_runner)
        self.assertEqual(len(calls), 1)
        self.assertEqual(res["fetched_at"], "2026-11-30T13:00:00Z")
        self.assertEqual(export.read_report_cache(self.cache_path)["fetched_at"], "2026-11-30T13:00:00Z")
        self.assertFalse(self.lock_path.exists())

        # 2. Garbage output -> old cache kept
        res = export.fetch_report(self.cache_path, self.poster_path, lock_path=self.lock_path, now=now, ttl=600, runner=lambda *a, **kw: "garbage")
        self.assertEqual(res["fetched_at"], "2026-11-30T13:00:00Z")

        # 3. Success -> cache updated atomically
        res = export.fetch_report(self.cache_path, self.poster_path, lock_path=self.lock_path, now=now, ttl=600, runner=lambda *a, **kw: DRYRUN_FIXTURE)
        self.assertEqual(res["fetched_at"], "2026-11-30T14:00:00Z")
        self.assertEqual(export.read_report_cache(self.cache_path)["fetched_at"], "2026-11-30T14:00:00Z")
        self.assertFalse(self.lock_path.exists())

    def test_lock_prevents_concurrent_fetch_and_clears_stale_lock(self):
        now = datetime(2026, 11, 30, 14, 0, 0, tzinfo=timezone.utc)
        self.lock_path.write_text("99999\n", encoding="utf-8")
        calls = []

        def runner(cmd, timeout, env):
            calls.append(cmd)
            return DRYRUN_FIXTURE

        # Fresh lock -> skip fetch
        res = export.fetch_report(self.cache_path, self.poster_path, lock_path=self.lock_path, now=now, lock_stale=120, runner=runner)
        self.assertIsNone(res)
        self.assertEqual(calls, [])
        self.assertTrue(self.lock_path.exists())

        # Make lock stale -> cleared and fetch proceeds
        stale_mtime = time.time() - 300
        os.utime(self.lock_path, (stale_mtime, stale_mtime))
        res = export.fetch_report(self.cache_path, self.poster_path, lock_path=self.lock_path, now=now, lock_stale=120, runner=runner)
        self.assertEqual(len(calls), 1)
        self.assertIsNotNone(res)
        self.assertEqual(res["fetched_at"], "2026-11-30T14:00:00Z")
        self.assertFalse(self.lock_path.exists())

    def test_missing_poster_is_silent_noop(self):
        missing = self.dir / "does-not-exist.py"
        calls = []
        res = export.fetch_report(self.cache_path, missing, lock_path=self.lock_path, runner=lambda *a, **kw: calls.append(a))
        self.assertIsNone(res)
        self.assertEqual(calls, [])

    def test_poster_env_adds_cli_paths(self):
        env = export.poster_env({"HOME": "/Users/test", "PATH": "/usr/bin:/bin"})
        parts = env["PATH"].split(os.pathsep)
        self.assertIn("/Users/test/.local/bin", parts)
        self.assertIn("/opt/homebrew/bin", parts)
        self.assertIn("/usr/local/bin", parts)
        self.assertIn("/usr/bin", parts)


if __name__ == "__main__":
    unittest.main()
