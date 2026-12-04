"""Tests for install.sh hygiene: existing theme/plugin switches untouched, files copied, idempotent second run, plist safety."""
import json
import os
import plistlib
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
INSTALL_SH = REPO / "install.sh"

EXPECTED_THEMES = [
    "FrostedGlass.theme.css",
]
EXPECTED_PLUGINS = [
    "ControlsPanel.plugin.js",
    "UsagePanel.plugin.js",
    "HealthPanel.plugin.js",
    "ChannelPanes.plugin.js",
    "PinnedChannels.plugin.js",
    "PromptPad.plugin.js",
    "AgentsPanel.plugin.js",
    "ReplyReader.plugin.js",
]
EXPECTED_PLUGIN_KEYS = [
    "ControlsPanel",
    "UsagePanel",
    "HealthPanel",
    "ChannelPanes",
    "PinnedChannels",
    "PromptPad",
    "AgentsPanel",
    "ReplyReader",
]


def run_install(
    bd_dir: Path,
    agents_dir: Path,
    *extra_args: str,
    extra_env=None,
    check: bool = True,
) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env["BD_DIR"] = str(bd_dir)
    env["LAUNCH_AGENTS_DIR"] = str(agents_dir)
    env["BD_ASSUME_DISCORD_CLOSED"] = "1"
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        ["/bin/bash", str(INSTALL_SH), "--dry-run", *extra_args],
        env=env,
        capture_output=True,
        text=True,
        check=check,
    )


class TestInstallScript(unittest.TestCase):
    def test_existing_switches_preserved_and_second_run_noop(self):
        with tempfile.TemporaryDirectory(prefix="bd-install-test-") as tmp:
            root = Path(tmp)
            bd = root / "BetterDiscord"
            agents = root / "LaunchAgents"
            (bd / "themes").mkdir(parents=True)
            (bd / "plugins").mkdir(parents=True)
            stable = bd / "data" / "stable"
            stable.mkdir(parents=True)

            # Existing user config: Frosted Glass OFF, custom theme ON; ControlsPanel ON, UsagePanel OFF, custom plugin ON
            orig_themes_raw = '{\n    "Frosted Glass": false,\n    "SomeOtherTheme": true\n}\n'
            themes_path = stable / "themes.json"
            themes_path.write_text(orig_themes_raw)

            plugins_path = stable / "plugins.json"
            plugins_path.write_text(json.dumps({
                "ControlsPanel": True,
                "UsagePanel": False,
                "SomeOtherPlugin": True,
            }, indent=4))

            orig_themes_stat = themes_path.stat()
            time.sleep(0.02)

            # Run 1
            res1 = run_install(bd, agents)
            self.assertIn("Copied the theme, 8 plugins and 3 collector scripts.", res1.stdout)
            self.assertNotIn("Started background job", res1.stdout)

            # Verify only expected theme and all plugin files copied
            self.assertEqual(sorted(p.name for p in (bd / "themes").iterdir()), EXPECTED_THEMES)
            for name in EXPECTED_THEMES:
                self.assertTrue((bd / "themes" / name).is_file(), f"missing theme {name}")
            for name in EXPECTED_PLUGINS:
                self.assertTrue((bd / "plugins" / name).is_file(), f"missing plugin {name}")
            self.assertTrue((bd / "usage-panel" / "export.py").is_file())
            self.assertTrue((bd / "usage-panel" / "health-export.py").is_file())
            self.assertTrue((bd / "agents-panel" / "ccdm_state.py").is_file())

            # themes.json must be completely untouched (bytes and mtime)
            self.assertEqual(themes_path.read_text(), orig_themes_raw)
            self.assertEqual(themes_path.stat().st_mtime_ns, orig_themes_stat.st_mtime_ns)

            # plugins.json preserves existing values and adds missing keys as False
            p_after1 = json.loads(plugins_path.read_text())
            self.assertIs(p_after1["ControlsPanel"], True)
            self.assertIs(p_after1["UsagePanel"], False)
            self.assertIs(p_after1["SomeOtherPlugin"], True)
            for k in EXPECTED_PLUGIN_KEYS:
                self.assertIn(k, p_after1)
                if k not in ("ControlsPanel", "UsagePanel"):
                    self.assertIs(p_after1[k], False, f"{k} should arrive switched off")

            # Snapshot mtimes and contents across the fake BetterDiscord folder before Run 2
            snap1 = {
                str(p.relative_to(bd)): (p.stat().st_mtime_ns, p.read_bytes())
                for p in sorted(bd.rglob("*"))
                if p.is_file()
            }
            time.sleep(0.02)

            # Run 2: strict no-op
            res2 = run_install(bd, agents)
            self.assertIn("Existing theme and plugin switches left unchanged.", res2.stdout)
            snap2 = {
                str(p.relative_to(bd)): (p.stat().st_mtime_ns, p.read_bytes())
                for p in sorted(bd.rglob("*"))
                if p.is_file()
            }
            self.assertEqual(snap1, snap2)

    def test_fresh_install_creates_defaults_with_plugins_off(self):
        with tempfile.TemporaryDirectory(prefix="bd-install-fresh-") as tmp:
            root = Path(tmp)
            bd = root / "BetterDiscord"
            agents = root / "LaunchAgents"
            (bd / "themes").mkdir(parents=True)
            (bd / "plugins").mkdir(parents=True)

            run_install(bd, agents, "--no-jobs")
            stable = bd / "data" / "stable"
            themes = json.loads((stable / "themes.json").read_text())
            plugins = json.loads((stable / "plugins.json").read_text())
            self.assertEqual(themes, {"Frosted Glass": True})
            self.assertEqual(plugins, {k: False for k in EXPECTED_PLUGIN_KEYS})
            # --no-jobs writes no plists
            self.assertFalse(agents.exists())

    def test_plists_rendered_with_ccdm_labels_and_dry_run_legacy_preview(self):
        with tempfile.TemporaryDirectory(prefix="bd-install-plists-") as tmp:
            root = Path(tmp)
            fake_home = root / "home"
            (fake_home / "Library" / "Application Support" / "CCDM" / "usage-stats").mkdir(parents=True)
            (fake_home / "Library" / "Application Support" / "CCDM" / "usage-stats" / "history.sqlite3").write_text("")
            (fake_home / ".local" / "state" / "ccdm").mkdir(parents=True)

            bd = root / "CustomBD"
            agents = root / "LaunchAgents"
            (bd / "themes").mkdir(parents=True)
            (bd / "plugins").mkdir(parents=True)
            agents.mkdir(parents=True)

            # Seed legacy plists under an old prefix
            legacy_files = [
                agents / "com.example.old.bd-usage-panel.plist",
                agents / "com.example.old.bd-health-panel.plist",
                agents / "com.example.old.bd-agents-panel.plist",
            ]
            for lf in legacy_files:
                lf.write_text("<plist/>")

            res = run_install(
                bd,
                agents,
                extra_env={
                    "HOME": str(fake_home),
                    "BD_LEGACY_LABEL_PREFIX": "com.example.old",
                },
            )
            # --dry-run must preview legacy cleanup without deleting seeded legacy plists
            for lf in legacy_files:
                self.assertTrue(lf.exists(), f"--dry-run must not delete legacy plist: {lf}")
            for suffix in ("bd-usage-panel", "bd-health-panel", "bd-agents-panel"):
                self.assertIn(f"Dry run: would remove legacy LaunchAgent com.example.old.{suffix}.", res.stdout)

            expected_poster = str(REPO.parent / "scripts" / "usage-stats-poster.py")
            for label in ("com.ccdm.bd-usage-panel", "com.ccdm.bd-health-panel", "com.ccdm.bd-agents-panel"):
                plist_path = agents / f"{label}.plist"
                self.assertTrue(plist_path.is_file(), f"missing rendered plist {label}")
                parsed = plistlib.loads(plist_path.read_bytes())
                self.assertEqual(parsed["Label"], label)
                raw = plist_path.read_text(encoding="utf-8")
                self.assertNotIn("__BD__", raw)
                self.assertNotIn("__POSTER__", raw)

                if label == "com.ccdm.bd-usage-panel":
                    self.assertEqual(parsed["ProgramArguments"][2], f"{bd}/usage-panel/export.py")
                    self.assertIn("BD_USAGE_POSTER", parsed["EnvironmentVariables"])
                    if Path(expected_poster).is_file():
                        self.assertEqual(parsed["EnvironmentVariables"]["BD_USAGE_POSTER"], expected_poster)
                elif label == "com.ccdm.bd-health-panel":
                    self.assertEqual(parsed["ProgramArguments"][2], f"{bd}/usage-panel/health-export.py")
                    self.assertEqual(parsed["ProgramArguments"][4], f"{bd}/usage-panel/health.json")
                elif label == "com.ccdm.bd-agents-panel":
                    self.assertEqual(parsed["ProgramArguments"][3], f"{bd}/agents-panel/ccdm_state.py")
                    self.assertEqual(parsed["EnvironmentVariables"]["AGENTS_OUT"], f"{bd}/agents-panel/state.json")

    def test_plist_round_trip_with_xml_special_chars_and_placeholder_text(self):
        with tempfile.TemporaryDirectory(prefix="bd-install-special-") as tmp:
            root = Path(tmp)
            tricky_bd = root / "A&B <__POSTER__>" / "BetterDiscord"
            tricky_poster = root / "poster & <__BD__>.py"
            tricky_db = root / "db & <usage>" / "history.sqlite3"
            tricky_state = root / "state & <ccdm>"
            agents = root / "LaunchAgents"

            (tricky_bd / "themes").mkdir(parents=True)
            (tricky_bd / "plugins").mkdir(parents=True)
            tricky_poster.write_text("#!/usr/bin/env python3\n")
            tricky_db.parent.mkdir(parents=True)
            tricky_db.write_text("")
            tricky_state.mkdir(parents=True)

            run_install(
                tricky_bd,
                agents,
                extra_env={
                    "BD_USAGE_POSTER": str(tricky_poster),
                    "BD_USAGE_DB": str(tricky_db),
                    "CCDM_STATE_DIR": str(tricky_state),
                },
            )

            usage_plist = plistlib.loads((agents / "com.ccdm.bd-usage-panel.plist").read_bytes())
            self.assertEqual(usage_plist["ProgramArguments"][2], f"{tricky_bd}/usage-panel/export.py")
            self.assertEqual(usage_plist["WatchPaths"][0], f"{tricky_bd}/usage-panel/refresh-request")
            self.assertEqual(usage_plist["StandardErrorPath"], f"{tricky_bd}/usage-panel/export.err.log")
            self.assertEqual(usage_plist["EnvironmentVariables"]["BD_USAGE_POSTER"], str(tricky_poster))
            self.assertEqual(usage_plist["EnvironmentVariables"]["BD_USAGE_DB"], str(tricky_db))

            health_plist = plistlib.loads((agents / "com.ccdm.bd-health-panel.plist").read_bytes())
            self.assertEqual(health_plist["ProgramArguments"][2], f"{tricky_bd}/usage-panel/health-export.py")
            self.assertEqual(health_plist["ProgramArguments"][4], f"{tricky_bd}/usage-panel/health.json")
            self.assertEqual(health_plist["StandardErrorPath"], f"{tricky_bd}/usage-panel/health-export.err.log")

            agents_plist = plistlib.loads((agents / "com.ccdm.bd-agents-panel.plist").read_bytes())
            self.assertEqual(agents_plist["ProgramArguments"][3], f"{tricky_bd}/agents-panel/ccdm_state.py")
            self.assertEqual(agents_plist["StandardErrorPath"], f"{tricky_bd}/agents-panel/ccdm_state.err.log")
            self.assertEqual(agents_plist["EnvironmentVariables"]["AGENTS_OUT"], f"{tricky_bd}/agents-panel/state.json")
            self.assertEqual(agents_plist["EnvironmentVariables"]["CCDM_STATE_DIR"], str(tricky_state))

    def test_invalid_legacy_label_prefix_rejected(self):
        with tempfile.TemporaryDirectory(prefix="bd-install-legacy-invalid-") as tmp:
            root = Path(tmp)
            bd = root / "BetterDiscord"
            agents = root / "LaunchAgents"
            (bd / "themes").mkdir(parents=True)
            (bd / "plugins").mkdir(parents=True)
            agents.mkdir(parents=True)

            # Seed sentinel files outside LaunchAgents and under com.ccdm to ensure nothing is touched
            outside_sentinel = root / "escape.bd-health-panel.plist"
            outside_sentinel.write_text("keep-me")
            ccdm_sentinel = agents / "com.ccdm.bd-health-panel.plist"
            ccdm_sentinel.write_text("keep-me")

            for bad_prefix in ("../escape", "foo/bar", "com.ccdm", ".leadingdot", "bad prefix"):
                res = run_install(
                    bd,
                    agents,
                    extra_env={"BD_LEGACY_LABEL_PREFIX": bad_prefix},
                    check=False,
                )
                self.assertEqual(res.returncode, 2, f"expected exit 2 for {bad_prefix!r}, got {res.returncode}")
                self.assertIn("Invalid BD_LEGACY_LABEL_PREFIX", res.stderr)
                self.assertTrue(outside_sentinel.is_file(), f"outside file touched for {bad_prefix!r}")
                self.assertEqual(outside_sentinel.read_text(), "keep-me")
                self.assertEqual(ccdm_sentinel.read_text(), "keep-me")

    def test_existing_addons_updated_in_place_preserving_inode(self):
        with tempfile.TemporaryDirectory(prefix="bd-install-inplace-") as tmp:
            root = Path(tmp)
            bd = root / "BetterDiscord"
            agents = root / "LaunchAgents"
            (bd / "themes").mkdir(parents=True)
            (bd / "plugins").mkdir(parents=True)

            # Seed existing older theme & plugin files
            theme_dst = bd / "themes" / "FrostedGlass.theme.css"
            plugin_dst = bd / "plugins" / "UsagePanel.plugin.js"
            theme_dst.write_text("/* old theme */\n")
            plugin_dst.write_text("// old plugin\n")
            theme_ino = theme_dst.stat().st_ino
            plugin_ino = plugin_dst.stat().st_ino

            run_install(bd, agents, "--no-jobs")

            # Contents updated to match repo, while keeping the exact same inodes so BetterDiscord's watcher hot-reloads cleanly
            self.assertEqual(theme_dst.read_bytes(), (REPO / "theme" / "FrostedGlass.theme.css").read_bytes())
            self.assertEqual(plugin_dst.read_bytes(), (REPO / "UsagePanel.plugin.js").read_bytes())
            self.assertEqual(theme_dst.stat().st_ino, theme_ino)
            self.assertEqual(plugin_dst.stat().st_ino, plugin_ino)
            self.assertEqual([p.name for p in (bd / "themes").iterdir() if p.name.startswith(".")], [])
            self.assertEqual([p.name for p in (bd / "plugins").iterdir() if p.name.startswith(".")], [])


if __name__ == "__main__":
    unittest.main()
