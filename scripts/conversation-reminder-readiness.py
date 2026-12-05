#!/usr/bin/env python3
"""Show whether one registered project supports observe-only reminder events."""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys


_TEST_STATE = os.environ.get("CCDM_TEST_STATE")
if not (_TEST_STATE and os.path.abspath(__file__).startswith(os.path.dirname(_TEST_STATE))):
    sys.dont_write_bytecode = True  # no __pycache__ beside the scripts
_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from ccdmlib.platform import commands, proc  # noqa: E402

_EVENTS_PATH = Path(__file__).with_name("conversation-reminder-events.py")
_SPEC = importlib.util.spec_from_file_location("ccdm_conversation_reminder_events", _EVENTS_PATH)
if _SPEC is None or _SPEC.loader is None:
    raise RuntimeError("Conversation Reminder event receiver is unavailable")
_EVENTS = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_EVENTS)


def _windows_process_live(pid: int, started_at: object, script: str) -> bool:
    """The Windows answer, from the process table alone.

    ``os.kill(pid, 0)`` must never run here: signal 0 is ``CTRL_C_EVENT`` on
    Windows and can stop a whole console process group. A marker without a
    start time (an older channel server) is checked by PID and command line.
    """
    started = started_at if isinstance(started_at, str) and started_at else None
    if not proc.alive(pid, started):
        return False
    arguments = proc.command_line(pid)
    # A reused PID belongs to some other program, never the channel server.
    return arguments is not None and any(script in argument for argument in arguments)


def adapter_process_live(pid: object, script: str = "ccdm-channel-server.js", started_at: object = None) -> bool:
    """True only while the recorded launch-scoped Claude channel server is running."""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    if sys.platform == "win32":
        return _windows_process_live(pid, started_at, script)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    try:
        ps = "/bin/ps" if os.path.exists("/bin/ps") else "ps"
        command = subprocess.run([ps, "-p", str(pid), "-ww", "-o", "command="], capture_output=True,
                                 text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    # A reused PID belongs to some other program, never the channel server.
    return script in command


def build_readiness(project_name: str, project_root: Path, state_dir: Path) -> dict:
    missing_credentials: list[str] = []
    assignment_mismatches: list[str] = []
    unsupported_capabilities: list[str] = []
    assignment_summary = None
    provider = "unknown"
    try:
        registry = _EVENTS.load_registry(project_root)
    except (OSError, json.JSONDecodeError, ValueError):
        registry = {}
        assignment_mismatches.append("registry.json is unavailable or invalid")
    try:
        assignment = _EVENTS.assignment_for(registry, project_name)
    except KeyError:
        assignment = None
        assignment_mismatches.append("project is not registered")
    except ValueError:
        assignment = None
        assignment_mismatches.append("project assignment is incomplete or ambiguous")
    if assignment:
        project = assignment["project"]
        provider = project.get("type") or "claude"
        assignment_summary = {
            "channel_id": assignment["channel_id"],
            "bot_id": assignment["bot_id"],
            "generation": assignment["generation"],
        }
        if provider not in {"codex", "claude", "gemini"}:
            unsupported_capabilities.append(f"provider {provider} has no reminder adapter")
        if str(project.get("path") or "").startswith("remote:") and provider in {"codex", "claude", "gemini"}:
            # Local events cannot prove an authenticated adapter on the remote host.
            unsupported_capabilities.append(
                f"remote {provider.capitalize()} adapter deployment is not verified by local readiness")
        if provider == "claude":
            try:
                capability = json.loads((state_dir / "capabilities" / f"{project_name}.json").read_text())
            except (OSError, json.JSONDecodeError):
                capability = {}
            # Every Claude launch is a Router launch whose CCDM channel server
            # records reminder events itself.
            verified = (
                capability.get("assignment_generation") == assignment["generation"]
                and capability.get("channel_id") == assignment["channel_id"]
                and capability.get("transport") == "ccdm-channel-server"
                and capability.get("server_version") == "1.0.0"
                and capability.get("hooks_configured") is True
                and capability.get("reply_tool_verified") is True
            )
            relaunch = f"; restart the session with {commands.script_ref('start-session')} {project_name}"
            if not verified:
                unsupported_capabilities.append(
                    "Claude launch-scoped transport is not verified for this assignment" + relaunch)
            elif not adapter_process_live(capability.get("pid"), started_at=capability.get("started_at")):
                # An exited channel server no longer records owner activity or replies.
                unsupported_capabilities.append(
                    "Claude launch-scoped transport is not running for this assignment" + relaunch)
        channel_matches = [
            name for name, candidate in (registry.get("projects") or {}).items()
            if isinstance(candidate, dict) and candidate.get("channel_id") == assignment["channel_id"]
        ]
        if len(channel_matches) != 1:
            assignment_mismatches.append("project channel assignment is ambiguous")

    receiver = _EVENTS.status_for(state_dir, project_name)
    if not receiver.get("available"):
        unsupported_capabilities.append("durable event receiver is unavailable")
    ready = not missing_credentials and not assignment_mismatches and not unsupported_capabilities
    return {
        "contract_version": 1,
        "project": project_name,
        "provider": provider,
        "status": "ready-observe-only" if ready else "blocked",
        "ready": ready,
        "delivery_enabled": False,
        "reminders_enabled": False,
        "missing_credentials": missing_credentials,
        "assignment_mismatches": assignment_mismatches,
        "unsupported_capabilities": unsupported_capabilities,
        "assignment": assignment_summary,
        "capabilities": {
            "scoped_reply_receipts": provider in {"codex", "claude", "gemini"},
            "attachment_reply_receipts": provider in {"codex", "claude", "gemini"},
            "successful_text_fallback_receipts": provider in {"codex", "gemini"},
            "progress_input_needed_disposition": provider in {"codex", "claude", "gemini"},
            "active_turn_resume_events": provider in {"codex", "claude", "gemini"},
            "owner_activity_events": True,
            "exact_close_interception": True,
            "durable_event_replay": receiver.get("available", False),
        },
        "event_receiver": receiver,
        "events": receiver.get("events", []),
        "tested_runtime": {
            "bridge_contract": (
                "Claude Code command hooks and the ccdm-channel-server.js MCP channel over stdio; local fake in the default E2E suite"
                if provider == "claude" else
                "agy ACP JSON-RPC over stdio; local fake in the default E2E suite"
                if provider == "gemini" else
                "Codex app-server JSON-RPC over WebSocket; local fake in the default E2E suite"
            ),
            "provider_login_used": False,
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", help="registered project key")
    parser.add_argument("--project-root", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--state-dir", type=Path, default=_EVENTS.default_state_dir())
    parser.add_argument("--json", action="store_true", help="print machine-readable status")
    args = parser.parse_args(argv)
    readiness = build_readiness(args.project, args.project_root.expanduser().resolve(), args.state_dir.expanduser())
    if args.json:
        print(json.dumps(readiness, sort_keys=True))
    else:
        print(f"{readiness['provider'].capitalize()} Conversation Reminder adapter: {readiness['status']}")
        print(f"Project: {readiness['project']}")
        print(f"Event receiver: {'available' if readiness['event_receiver']['available'] else 'unavailable'}")
        print(f"Reminder delivery: see {commands.reminders_ref()} status")
        if readiness["missing_credentials"]:
            print("Missing credentials: " + ", ".join(readiness["missing_credentials"]))
        if readiness["assignment_mismatches"]:
            print("Assignment mismatch: " + "; ".join(readiness["assignment_mismatches"]))
        if readiness["unsupported_capabilities"]:
            print("Unsupported capabilities: " + "; ".join(readiness["unsupported_capabilities"]))
        print(f"Committed lifecycle events: {readiness['event_receiver']['event_count']}")
        print(f"Uncommitted events: {readiness['event_receiver']['pending_count']}")
    return 0 if readiness["ready"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
