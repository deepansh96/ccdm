"""``ccdm root-watchdog``: keep the root agent alive when the Router is up.

Unlike Thread Conversations (which the Thread Supervisor respawns on demand),
the root agent is launched once at login. If ``root_agent`` or its tmux server
dies mid-session, root stays offline until an operator restarts it.

This module provides a cross-platform, single-instance watchdog check suitable
for periodic scheduling (such as macOS launchd ``StartInterval`` or Windows
Task Scheduler) as well as manual operator use:

- ``check``: query ``router.js status --json``; if the Router gateway is ready
  and no ``root`` session is connected, invoke ``scripts/ccdm restart-root``
  subject to cooldown, exponential backoff, locking, and the opt-out marker.
- ``status``: read-only report of enabled state, Router/root liveness, and
  persisted backoff state.
- ``enable`` / ``disable``: toggle the private opt-out marker so an operator
  can intentionally keep root stopped without fighting the scheduler.
- ``preflight``: read-only readiness check used by service installers.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

from ..platform import commands, exe, filelock, paths, private_fs, session_host
from ..platform.atomic import write_file_atomic
from . import _launch

WIN32 = sys.platform == "win32"

_NAME = "root-watchdog"
_MINIMUM_NODE_MAJOR = 22
_MINIMUM_PYTHON = (3, 9)
_ROUTER_STATUS_TIMEOUT_S = 30
_RESTART_TIMEOUT_S = 180
_DEFAULT_COOLDOWN_S = 120
_DEFAULT_MAX_BACKOFF_S = 1800
_MAX_SECONDS = 86400
_MAX_ERROR_CHARS = 300

_STATE_DIR_ENV = "CCDM_ROOT_WATCHDOG_STATE_DIR"
_NOW_OVERRIDE_ENV = "CCDM_ROOT_WATCHDOG_NOW_EPOCH"

_CODEX_ON_WINDOWS = (
    "Root Codex is not available on Windows yet: the Windows root is Claude only for now. "
    "Use --provider claude."
)

# Stripped before calling `restart-root` so the watchdog runs the restart
# synchronously instead of detaching as if invoked from inside root_agent.
_STRIPPED_CHILD_ENV = (
    "CCDM_DETACHED",
    "CCDM_SESSION_NAME",
    "CCDM_ROUTER_ROLE",
    "CCDM_ROUTER_KEY_FILE",
    "CCDM_THREAD_ID",
)


def _now_epoch() -> float:
    raw = os.environ.get(_NOW_OVERRIDE_ENV)
    if raw:
        try:
            value = float(raw)
            if value > 0:
                return value
        except ValueError:
            pass
    return time.time()


def _iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _state_dir(explicit: Optional[str] = None) -> Path:
    configured = explicit if explicit is not None else os.environ.get(_STATE_DIR_ENV)
    if configured:
        if not paths.is_abs(configured):
            raise ValueError(f"root-watchdog state directory must be an absolute path: {configured}")
        return Path(configured)
    return paths.state_root() / "root-watchdog"


def _disabled_path(state_dir: Path) -> Path:
    return state_dir / "disabled"


def _state_path(state_dir: Path) -> Path:
    return state_dir / "state.json"


def _lock_path(state_dir: Path) -> Path:
    return state_dir / "watchdog.lock"


def _is_disabled(state_dir: Path) -> bool:
    return _disabled_path(state_dir).exists()


def _load_state(state_dir: Path) -> Dict[str, Any]:
    path = _state_path(state_dir)
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _save_state(state_dir: Path, state: Dict[str, Any]) -> None:
    private_fs.ensure_private_dir(state_dir)
    payload = json.dumps(state, indent=2, sort_keys=True) + "\n"
    write_file_atomic(_state_path(state_dir), payload, mode=0o600)


def _router_node() -> str:
    configured = os.environ.get("CCDM_ROUTER_NODE")
    if configured:
        return configured
    if WIN32:
        try:
            return exe.node()["command"]
        except exe.ToolNotFound:
            return "node"
    return "node"


def _probe_router(root: Path) -> Dict[str, Any]:
    """Query ``router.js status --json`` without mutating anything."""
    router_script = root / "scripts" / "router.js"
    try:
        completed = subprocess.run(
            [_router_node(), str(router_script), "status", "--json"],
            cwd=str(root),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=_ROUTER_STATUS_TIMEOUT_S,
            creationflags=exe.child_console_flags(),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        return {
            "router_reachable": False,
            "gateway": None,
            "gateway_ready": False,
            "root_connected": False,
            "error": str(error),
        }

    if completed.returncode != 0:
        detail = _first_line(completed.stderr) or _first_line(completed.stdout) or f"router status exited {completed.returncode}"
        return {
            "router_reachable": False,
            "gateway": None,
            "gateway_ready": False,
            "root_connected": False,
            "error": detail,
        }

    try:
        data = json.loads(completed.stdout)
    except ValueError as error:
        return {
            "router_reachable": False,
            "gateway": None,
            "gateway_ready": False,
            "root_connected": False,
            "error": f"invalid router status JSON: {error}",
        }

    if not isinstance(data, dict):
        return {
            "router_reachable": False,
            "gateway": None,
            "gateway_ready": False,
            "root_connected": False,
            "error": "unexpected router status payload",
        }

    gateway = data.get("gateway")
    gateway_str = str(gateway) if gateway is not None else "unknown"
    sessions = data.get("sessions")
    root_connected = isinstance(sessions, list) and any(
        isinstance(session, dict) and session.get("role") == "root" for session in sessions
    )
    return {
        "router_reachable": True,
        "gateway": gateway_str,
        "gateway_ready": gateway_str == "ready",
        "root_connected": root_connected,
        "error": None,
    }


def _first_line(text: Optional[str]) -> Optional[str]:
    if not text:
        return None
    for raw in text.splitlines():
        line = raw.strip()
        if line:
            return line[:_MAX_ERROR_CHARS]
    return None


def _summarize_error(stderr: Optional[str], stdout: Optional[str], returncode: Optional[int]) -> str:
    line = _first_line(stderr) or _first_line(stdout)
    if line:
        return line
    if returncode is not None:
        return f"restart-root exited with status {returncode}"
    return "restart-root failed"


def _load_registry(root: Path) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    registry_path = root / "registry.json"
    try:
        data = json.loads(registry_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None, f"registry.json not found at {registry_path}"
    except (OSError, ValueError) as error:
        return None, f"registry.json is unavailable or invalid: {error}"
    if not isinstance(data, dict):
        return None, "registry.json must contain a JSON object"
    return data, None


def _codex_channel_blocker(registry: Dict[str, Any], channel: Optional[str]) -> Optional[str]:
    if channel or os.environ.get("ROOT_CODEX_CHANNEL_ID"):
        return None
    channels = registry.get("root_channels")
    if isinstance(channels, list):
        valid = [c for c in channels if isinstance(c, str) and c.strip()]
        if len(valid) == 1:
            return None
        if len(valid) > 1:
            return (
                "registry.json lists multiple root_channels; pass --channel <id> "
                "or set ROOT_CODEX_CHANNEL_ID for --provider codex"
            )
    root_channel = registry.get("root_channel_id")
    if isinstance(root_channel, str) and root_channel.strip():
        return None
    return "registry.json has no root channel configured for --provider codex (set root_channels or pass --channel)"


def _node_major() -> int:
    try:
        completed = subprocess.run(
            [_router_node(), "-p", "process.versions.node.split('.')[0]"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=15,
            creationflags=exe.child_console_flags(),
            check=False,
        )
        return int(completed.stdout.strip()) if completed.returncode == 0 else 0
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return 0


def _preflight_report(
    root: Path,
    state_dir: Path,
    provider: str,
    channel: Optional[str],
    check_router: bool = True,
) -> Dict[str, Any]:
    """Read-only configuration and runtime readiness check."""
    blockers: List[str] = []

    if sys.version_info < _MINIMUM_PYTHON:
        blockers.append(f"python {'.'.join(map(str, _MINIMUM_PYTHON))} or newer is required")
    if channel is not None and provider != "codex":
        blockers.append("--channel is only valid with --provider codex")
    if WIN32 and provider == "codex":
        blockers.append(_CODEX_ON_WINDOWS)

    if _node_major() < _MINIMUM_NODE_MAJOR:
        blockers.append(
            f"node {_MINIMUM_NODE_MAJOR} or newer is required at {_router_node()}; "
            "set CCDM_ROUTER_NODE to its absolute path"
        )

    for required in (root / "scripts" / "ccdm.py", root / "scripts" / "router.js"):
        if not required.is_file():
            blockers.append(f"required script not found: {required}")

    if session_host.backend_name() == "tmux" and not shutil.which("tmux"):
        blockers.append("tmux is required on PATH to launch root_agent")

    registry, reg_error = _load_registry(root)
    if reg_error is not None:
        blockers.append(reg_error)
    elif registry is not None:
        owner = registry.get("discord_user_id")
        if not isinstance(owner, str) or not owner.strip():
            blockers.append("registry.json has no CCDM owner (discord_user_id)")
        if provider == "codex":
            channel_err = _codex_channel_blocker(registry, channel)
            if channel_err:
                blockers.append(channel_err)

    if state_dir.exists():
        if state_dir.is_symlink() or not state_dir.is_dir():
            blockers.append(f"root-watchdog state path is not a directory: {state_dir}")
        elif not private_fs.is_private(state_dir):
            blockers.append(
                f"root-watchdog state directory is not private ({private_fs.fix_hint(state_dir, 'expected mode 0700')})"
            )

    router_probe = _probe_router(root) if check_router else None
    if check_router and router_probe is not None and not router_probe["router_reachable"]:
        blockers.append(
            f"the Router is not reachable; start the Router ({commands.start_router_hint()})"
        )

    return {
        "status": "blocked" if blockers else "ok",
        "blockers": blockers,
        "disabled": _is_disabled(state_dir),
        "provider": provider,
        "channel": channel,
        "state_dir": str(state_dir),
        "router_reachable": router_probe["router_reachable"] if router_probe is not None else None,
        "root_connected": router_probe["root_connected"] if router_probe is not None else None,
    }


def _emit(payload: Dict[str, Any], as_json: bool, text_line: str, stream: Any = None) -> None:
    target = stream if stream is not None else sys.stdout
    if as_json:
        print(json.dumps(payload, sort_keys=True), flush=True)
    else:
        print(text_line, file=target, flush=True)


def _log_line(now_iso: str, message: str) -> str:
    return f"{now_iso} {_NAME}: {message}"


def _run_restart_root(root: Path, provider: str, channel: Optional[str]) -> Tuple[int, str, str]:
    cmd = [sys.executable, str(root / "scripts" / "ccdm.py"), "restart-root"]
    if provider == "codex":
        cmd.extend(["--provider", "codex"])
        if channel:
            cmd.append(channel)

    env = dict(os.environ)
    for key in _STRIPPED_CHILD_ENV:
        env.pop(key, None)
    env["PYTHONUTF8"] = "1"

    try:
        completed = subprocess.run(
            cmd,
            cwd=str(root),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=_RESTART_TIMEOUT_S,
            creationflags=exe.child_console_flags(),
            check=False,
        )
        return completed.returncode, completed.stdout, completed.stderr
    except subprocess.TimeoutExpired as error:
        return 1, "", f"restart-root timed out after {_RESTART_TIMEOUT_S}s: {error}"
    except OSError as error:
        return 1, "", f"failed to execute restart-root: {error}"


def _perform_check(
    root: Path,
    state_dir: Path,
    provider: str,
    channel: Optional[str],
    cooldown: int,
    max_backoff: int,
    dry_run: bool,
    as_json: bool,
) -> int:
    now = _now_epoch()
    now_iso = _iso(now)

    if _is_disabled(state_dir):
        payload = {
            "action": "disabled",
            "disabled": True,
            "restarted": False,
            "provider": provider,
            "channel": channel,
            "state_dir": str(state_dir),
            "dry_run": dry_run,
        }
        _emit(payload, as_json, _log_line(now_iso, "disabled; skipping check"))
        return 0

    probe = _probe_router(root)
    if not probe["router_reachable"]:
        payload = {
            "action": "router_unavailable",
            "disabled": False,
            "restarted": False,
            "router_reachable": False,
            "gateway": probe["gateway"],
            "root_connected": False,
            "error": probe["error"],
            "dry_run": dry_run,
        }
        _emit(payload, as_json, _log_line(now_iso, f"Router unavailable ({probe['error']}); skipping restart"))
        return 0

    if not probe["gateway_ready"]:
        payload = {
            "action": "router_not_ready",
            "disabled": False,
            "restarted": False,
            "router_reachable": True,
            "gateway": probe["gateway"],
            "root_connected": False,
            "dry_run": dry_run,
        }
        _emit(payload, as_json, _log_line(now_iso, f"Router gateway is '{probe['gateway']}' (not ready); skipping restart"))
        return 0

    state = _load_state(state_dir)

    if probe["root_connected"]:
        needs_reset = (
            int(state.get("consecutive_failures") or 0) != 0
            or state.get("next_eligible_epoch") is not None
            or state.get("last_error") is not None
        )
        if needs_reset and not dry_run:
            state["consecutive_failures"] = 0
            state["next_eligible_epoch"] = None
            state["next_eligible_at"] = None
            state["last_error"] = None
            state["last_outcome"] = "root_connected"
            _save_state(state_dir, state)
        payload = {
            "action": "root_connected",
            "disabled": False,
            "restarted": False,
            "router_reachable": True,
            "gateway": probe["gateway"],
            "root_connected": True,
            "backoff_reset": needs_reset and not dry_run,
            "dry_run": dry_run,
        }
        _emit(payload, as_json, _log_line(now_iso, "root is connected; nothing to do"))
        return 0

    next_eligible = state.get("next_eligible_epoch")
    if isinstance(next_eligible, (int, float)) and now < float(next_eligible):
        remaining = max(1, int(round(float(next_eligible) - now)))
        payload = {
            "action": "cooling_down",
            "disabled": False,
            "restarted": False,
            "router_reachable": True,
            "gateway": probe["gateway"],
            "root_connected": False,
            "consecutive_failures": int(state.get("consecutive_failures") or 0),
            "next_eligible_at": state.get("next_eligible_at") or _iso(float(next_eligible)),
            "retry_in_seconds": remaining,
            "dry_run": dry_run,
        }
        _emit(
            payload,
            as_json,
            _log_line(now_iso, f"root disconnected, cooling down ({remaining}s remaining); skipping restart"),
        )
        return 0

    if dry_run:
        payload = {
            "action": "would_restart",
            "disabled": False,
            "restarted": False,
            "router_reachable": True,
            "gateway": probe["gateway"],
            "root_connected": False,
            "provider": provider,
            "channel": channel,
            "dry_run": True,
        }
        _emit(payload, as_json, _log_line(now_iso, f"dry-run: root disconnected; would restart root ({provider})"))
        return 0

    rc, stdout, stderr = _run_restart_root(root, provider, channel)
    finished = _now_epoch()
    finished_iso = _iso(finished)
    effective_max = max(max_backoff, cooldown)

    if rc == 0:
        next_epoch = (finished + cooldown) if cooldown > 0 else None
        state.update({
            "consecutive_failures": 0,
            "last_attempt_at": finished_iso,
            "last_attempt_epoch": finished,
            "last_restart_at": finished_iso,
            "last_outcome": "restarted",
            "last_error": None,
            "next_eligible_epoch": next_epoch,
            "next_eligible_at": _iso(next_epoch) if next_epoch is not None else None,
            "provider": provider,
            "channel": channel,
        })
        _save_state(state_dir, state)
        payload = {
            "action": "restarted",
            "disabled": False,
            "restarted": True,
            "router_reachable": True,
            "gateway": probe["gateway"],
            "root_connected": True,
            "provider": provider,
            "channel": channel,
            "consecutive_failures": 0,
            "next_eligible_at": state["next_eligible_at"],
            "dry_run": False,
        }
        _emit(payload, as_json, _log_line(finished_iso, f"restarted root ({provider})"))
        return 0

    failures = int(state.get("consecutive_failures") or 0) + 1
    backoff_s = min(effective_max, cooldown * (2 ** (failures - 1))) if cooldown > 0 else 0
    next_epoch = (finished + backoff_s) if backoff_s > 0 else None
    error_summary = _summarize_error(stderr, stdout, rc)
    state.update({
        "consecutive_failures": failures,
        "last_attempt_at": finished_iso,
        "last_attempt_epoch": finished,
        "last_outcome": "restart_failed",
        "last_error": error_summary,
        "next_eligible_epoch": next_epoch,
        "next_eligible_at": _iso(next_epoch) if next_epoch is not None else None,
        "provider": provider,
        "channel": channel,
    })
    _save_state(state_dir, state)
    payload = {
        "action": "restart_failed",
        "disabled": False,
        "restarted": False,
        "router_reachable": True,
        "gateway": probe["gateway"],
        "root_connected": False,
        "provider": provider,
        "channel": channel,
        "consecutive_failures": failures,
        "backoff_seconds": backoff_s,
        "next_eligible_at": state["next_eligible_at"],
        "error": error_summary,
        "dry_run": False,
    }
    _emit(
        payload,
        as_json,
        _log_line(finished_iso, f"restart failed (attempt {failures}, backoff {backoff_s}s): {error_summary}"),
        stream=sys.stderr,
    )
    return 1


def _cmd_check(args: argparse.Namespace) -> int:
    if args.channel is not None and args.provider != "codex":
        args.parser.error("--channel is only for root Codex: add --provider codex")
    if WIN32 and args.provider == "codex":
        print(f"ccdm: {_CODEX_ON_WINDOWS}", file=sys.stderr, flush=True)
        return 1
    try:
        state_dir = _state_dir(args.state_dir)
    except ValueError as error:
        print(f"ccdm: {error}", file=sys.stderr, flush=True)
        return 2

    root = _launch.repo_root()

    if args.dry_run or _is_disabled(state_dir):
        return _perform_check(
            root=root,
            state_dir=state_dir,
            provider=args.provider,
            channel=args.channel,
            cooldown=args.cooldown,
            max_backoff=args.max_backoff,
            dry_run=args.dry_run,
            as_json=args.json,
        )

    private_fs.ensure_private_dir(state_dir)
    lock_file = _lock_path(state_dir)
    with lock_file.open("a+b") as handle:
        if not WIN32:
            os.chmod(lock_file, 0o600)
        if not filelock.try_lock(handle):
            now_iso = _iso(_now_epoch())
            payload = {
                "action": "locked",
                "disabled": False,
                "restarted": False,
                "state_dir": str(state_dir),
                "dry_run": False,
            }
            _emit(payload, args.json, _log_line(now_iso, "another watchdog check is already running; skipping"))
            return 0
        try:
            return _perform_check(
                root=root,
                state_dir=state_dir,
                provider=args.provider,
                channel=args.channel,
                cooldown=args.cooldown,
                max_backoff=args.max_backoff,
                dry_run=False,
                as_json=args.json,
            )
        finally:
            try:
                filelock.unlock(handle)
            except OSError:
                pass


def _status_payload(root: Path, state_dir: Path) -> Dict[str, Any]:
    probe = _probe_router(root)
    state = _load_state(state_dir)
    now = _now_epoch()
    next_eligible = state.get("next_eligible_epoch")
    cooling_down = isinstance(next_eligible, (int, float)) and now < float(next_eligible)
    return {
        "enabled": not _is_disabled(state_dir),
        "disabled": _is_disabled(state_dir),
        "state_dir": str(state_dir),
        "router_reachable": probe["router_reachable"],
        "gateway": probe["gateway"],
        "gateway_ready": probe["gateway_ready"],
        "root_connected": probe["root_connected"],
        "consecutive_failures": int(state.get("consecutive_failures") or 0),
        "cooling_down": cooling_down,
        "last_attempt_at": state.get("last_attempt_at"),
        "last_restart_at": state.get("last_restart_at"),
        "last_outcome": state.get("last_outcome"),
        "last_error": state.get("last_error"),
        "next_eligible_at": state.get("next_eligible_at"),
        "provider": state.get("provider"),
        "channel": state.get("channel"),
    }


def _cmd_status(args: argparse.Namespace) -> int:
    try:
        state_dir = _state_dir(args.state_dir)
    except ValueError as error:
        print(f"ccdm: {error}", file=sys.stderr, flush=True)
        return 2
    payload = _status_payload(_launch.repo_root(), state_dir)
    if args.json:
        print(json.dumps(payload, sort_keys=True), flush=True)
    else:
        mode = "disabled" if payload["disabled"] else "enabled"
        router_text = (
            f"reachable (gateway={payload['gateway']})" if payload["router_reachable"] else "unreachable"
        )
        root_text = "connected" if payload["root_connected"] else "disconnected"
        print(f"root-watchdog: {mode}")
        print(f"state_dir: {payload['state_dir']}")
        print(f"router: {router_text}")
        print(f"root: {root_text}")
        print(f"consecutive_failures: {payload['consecutive_failures']}")
        if payload["last_outcome"]:
            print(f"last_outcome: {payload['last_outcome']} (at {payload['last_attempt_at'] or 'unknown'})")
        if payload["last_restart_at"]:
            print(f"last_restart_at: {payload['last_restart_at']}")
        if payload["cooling_down"] and payload["next_eligible_at"]:
            print(f"next_eligible_at: {payload['next_eligible_at']}")
        if payload["last_error"]:
            print(f"last_error: {payload['last_error']}")
    return 0


def _cmd_disable(args: argparse.Namespace) -> int:
    try:
        state_dir = _state_dir(args.state_dir)
    except ValueError as error:
        print(f"ccdm: {error}", file=sys.stderr, flush=True)
        return 2
    private_fs.ensure_private_dir(state_dir)
    private_fs.write_private(_disabled_path(state_dir), "")
    payload = _status_payload(_launch.repo_root(), state_dir)
    _emit(payload, args.json, f"root-watchdog disabled (marker: {_disabled_path(state_dir)})")
    return 0


def _cmd_enable(args: argparse.Namespace) -> int:
    try:
        state_dir = _state_dir(args.state_dir)
    except ValueError as error:
        print(f"ccdm: {error}", file=sys.stderr, flush=True)
        return 2
    if state_dir.exists():
        if state_dir.is_symlink() or not state_dir.is_dir():
            print(f"ccdm: root-watchdog state path is not a directory: {state_dir}", file=sys.stderr, flush=True)
            return 2
        if not private_fs.is_private(state_dir):
            hint = private_fs.fix_hint(state_dir, "expected mode 0700")
            print(f"ccdm: root-watchdog state directory is not private ({hint})", file=sys.stderr, flush=True)
            return 2
    _disabled_path(state_dir).unlink(missing_ok=True)
    payload = _status_payload(_launch.repo_root(), state_dir)
    _emit(payload, args.json, "root-watchdog enabled")
    return 0


def _cmd_preflight(args: argparse.Namespace) -> int:
    try:
        state_dir = _state_dir(args.state_dir)
    except ValueError as error:
        payload = {"status": "blocked", "blockers": [str(error)], "disabled": False}
        _emit(payload, args.json, f"root-watchdog preflight blocked: {error}", stream=sys.stderr)
        return 2
    report = _preflight_report(
        root=_launch.repo_root(),
        state_dir=state_dir,
        provider=args.provider,
        channel=args.channel,
        check_router=not args.skip_router_check,
    )
    if args.json:
        print(json.dumps(report, sort_keys=True), flush=True)
    elif report["status"] == "ok":
        print("root-watchdog preflight: ok", flush=True)
    else:
        print("root-watchdog preflight: blocked", file=sys.stderr, flush=True)
        for blocker in report["blockers"]:
            print(f"  - {blocker}", file=sys.stderr, flush=True)
    return 0 if report["status"] == "ok" else 2


def _non_negative_seconds(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"must be a whole number of seconds: {value}")
    if parsed < 0 or parsed > _MAX_SECONDS:
        raise argparse.ArgumentTypeError(f"must be between 0 and {_MAX_SECONDS} seconds: {value}")
    return parsed


def register(subparsers: Any) -> None:
    parser = subparsers.add_parser(
        _NAME,
        help="monitor root_agent via the Router and restart it if disconnected",
        description=(
            "Watchdog for the root agent. Checks Router status and invokes "
            "`scripts/ccdm restart-root` when the Router gateway is ready but no root session is connected."
        ),
    )
    verbs = parser.add_subparsers(title="commands", metavar="<command>", dest="root_watchdog_command", required=True)

    check = verbs.add_parser("check", help="check whether root is connected and restart it if missing")
    check.add_argument("--provider", choices=("claude", "codex"), default="claude", help="root provider to launch (default: claude)")
    check.add_argument("--channel", default=None, help="root Codex channel id (only valid with --provider codex)")
    check.add_argument("--cooldown", type=_non_negative_seconds, default=_DEFAULT_COOLDOWN_S,
                       help=f"minimum seconds between restart attempts (default: {_DEFAULT_COOLDOWN_S})")
    check.add_argument("--max-backoff", type=_non_negative_seconds, default=_DEFAULT_MAX_BACKOFF_S,
                       help=f"maximum backoff seconds after repeated failures (default: {_DEFAULT_MAX_BACKOFF_S})")
    check.add_argument("--state-dir", default=None, help="override the private watchdog state directory")
    check.add_argument("--dry-run", action="store_true", help="report what would happen without restarting or writing state")
    check.add_argument("--json", action="store_true", help="print machine-readable JSON output")
    check.set_defaults(func=_cmd_check, parser=check)

    status = verbs.add_parser("status", help="show watchdog state, Router status, and root connection state")
    status.add_argument("--state-dir", default=None, help="override the private watchdog state directory")
    status.add_argument("--json", action="store_true", help="print machine-readable JSON output")
    status.set_defaults(func=_cmd_status, parser=status)

    disable = verbs.add_parser("disable", help="pause automatic root restarts until re-enabled")
    disable.add_argument("--state-dir", default=None, help="override the private watchdog state directory")
    disable.add_argument("--json", action="store_true", help="print machine-readable JSON output")
    disable.set_defaults(func=_cmd_disable, parser=disable)

    enable = verbs.add_parser("enable", help="re-enable automatic root restarts")
    enable.add_argument("--state-dir", default=None, help="override the private watchdog state directory")
    enable.add_argument("--json", action="store_true", help="print machine-readable JSON output")
    enable.set_defaults(func=_cmd_enable, parser=enable)

    preflight = verbs.add_parser("preflight", help="read-only check used by service installers")
    preflight.add_argument("--provider", choices=("claude", "codex"), default="claude", help="root provider to validate")
    preflight.add_argument("--channel", default=None, help="root Codex channel id (only valid with --provider codex)")
    preflight.add_argument("--state-dir", default=None, help="override the private watchdog state directory")
    preflight.add_argument("--skip-router-check", action="store_true", help="skip checking live Router reachability")
    preflight.add_argument("--json", action="store_true", help="print machine-readable JSON output")
    preflight.set_defaults(func=_cmd_preflight, parser=preflight)
