"""``ccdm root-watchdog``: keep the root agent alive when the Router is up.

Unlike Thread Conversations (which the Thread Supervisor respawns on demand),
the root agent is launched once at login. If ``root_agent`` or its tmux server
dies mid-session, root stays offline until an operator restarts it.

This module provides a cross-platform, single-instance watchdog check suitable
for periodic scheduling (such as macOS launchd ``StartInterval`` or Windows
Task Scheduler) as well as manual operator use:

- ``check``: query ``router.js status --json``; if the Router gateway is ready
  and no ``root`` session has been connected for at least ``--grace-period``
  seconds, invoke ``scripts/ccdm restart-root`` subject to cooldown,
  exponential backoff (for both failures and flapping roots), locking, and the
  opt-out marker.
- ``status``: read-only report of enabled state, Router/root liveness, and
  persisted grace/backoff state.
- ``enable`` / ``disable``: toggle the private opt-out marker so an operator
  can intentionally keep root stopped without fighting the scheduler.
- ``preflight``: read-only readiness check used by service installers.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import shutil
import signal
import stat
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
_ROUTER_STATUS_TIMEOUT_S = 45
_DEFAULT_GRACE_PERIOD_S = 90
_DEFAULT_COOLDOWN_S = 120
_DEFAULT_MAX_BACKOFF_S = 1800
_FLAP_WINDOW_S = 1800
_STABILITY_MIN_S = 60
_STABILITY_MAX_S = 300
_MAX_SECONDS = 86400
_MAX_EXPONENT = 30
_MAX_ERROR_CHARS = 300
_MAX_EPOCH = 4102444800.0  # 2100-01-01T00:00:00Z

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


def _safe_non_negative_int(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, int):
        return value if value >= 0 else 0
    if isinstance(value, float) and math.isfinite(value) and value >= 0:
        return int(value)
    return 0


def _safe_epoch(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return None
    if not isinstance(value, (int, float)):
        return None
    val = float(value)
    if not math.isfinite(val) or val <= 0.0 or val > _MAX_EPOCH:
        return None
    return val


def _safe_epoch_list(value: Any) -> List[float]:
    if not isinstance(value, list):
        return []
    result: List[float] = []
    for item in value:
        parsed = _safe_epoch(item)
        if parsed is not None:
            result.append(parsed)
    return result


def _now_epoch() -> float:
    raw = os.environ.get(_NOW_OVERRIDE_ENV)
    if raw:
        try:
            value = float(raw)
        except ValueError:
            value = 0.0
        parsed = _safe_epoch(value)
        if parsed is not None:
            return parsed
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


def _state_dir_blockers(state_dir: Path, require_private: bool = False) -> List[str]:
    """Inspect ``state_dir`` via ``lstat`` without following symlinks or creating anything."""
    try:
        info = os.lstat(state_dir)
    except FileNotFoundError:
        return []
    except OSError as error:
        return [f"root-watchdog state path cannot be inspected ({state_dir}): {error}"]

    if stat.S_ISLNK(info.st_mode):
        return [f"root-watchdog state path must not be a symlink: {state_dir}"]
    if WIN32 and bool(getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)):
        return [f"root-watchdog state path must not be a link or junction: {state_dir}"]
    if not stat.S_ISDIR(info.st_mode):
        return [f"root-watchdog state path is not a directory: {state_dir}"]
    if require_private:
        return private_fs.blockers(state_dir, label="root-watchdog state directory")
    return []


def _is_disabled(state_dir: Path) -> bool:
    if _state_dir_blockers(state_dir, require_private=False):
        return False
    try:
        return _disabled_path(state_dir).exists()
    except OSError:
        return False


def _load_state(state_dir: Path) -> Dict[str, Any]:
    path = _state_path(state_dir)
    try:
        if not path.is_file() or path.is_symlink():
            return {}
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _save_state(state_dir: Path, state: Dict[str, Any]) -> None:
    private_fs.ensure_private_dir(state_dir)
    payload = json.dumps(state, indent=2, sort_keys=True) + "\n"
    write_file_atomic(_state_path(state_dir), payload, mode=0o600)


def _router_node() -> str:
    if WIN32:
        try:
            return exe.node()["command"]
        except exe.ToolNotFound:
            return "node"
    return os.environ.get("CCDM_ROUTER_NODE") or "node"


def _restart_timeout_seconds(provider: str) -> int:
    env_name = "CCDM_CODEX_LAUNCH_TIMEOUT_S" if provider == "codex" else "CCDM_CLAUDE_LAUNCH_TIMEOUT_S"
    default_launch = 120.0 if provider == "codex" else 60.0
    try:
        launch = float(os.environ.get(env_name) or default_launch)
        if not math.isfinite(launch) or launch <= 0:
            launch = default_launch
    except ValueError:
        launch = default_launch
    # Allow Router check (45s) + teardown + launch timeout + margin.
    return max(210, int(math.ceil(launch)) + 90)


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
    """Match ``restart_root._read_root_channel``: require ``root_channels`` and validate membership."""
    raw_channels = registry.get("root_channels")
    if not isinstance(raw_channels, list):
        return "registry.json has no root_channels list configured for --provider codex"
    valid = [c for c in raw_channels if isinstance(c, str) and c.strip()]
    if not valid:
        return "registry.json has an empty root_channels list for --provider codex"

    chosen = channel or os.environ.get("ROOT_CODEX_CHANNEL_ID") or ""
    if chosen:
        if chosen not in valid:
            return f"root Codex channel '{chosen}' is not listed in registry.json root_channels"
        return None
    if len(valid) == 1:
        return None
    return (
        "registry.json lists multiple root_channels; pass --channel <id> "
        "or set ROOT_CODEX_CHANNEL_ID for --provider codex"
    )


def _provider_binary_blocker(provider: str) -> Optional[str]:
    if provider == "codex":
        configured = os.environ.get("CCDM_CODEX_PATH")
        if configured:
            if not paths.is_abs(configured) or not os.path.isfile(configured):
                return f"CCDM_CODEX_PATH is not a usable executable: {configured}"
            return None
        try:
            exe.codex()
            return None
        except exe.ToolNotFound as error:
            return str(error)
    try:
        exe.claude()
        return None
    except exe.ToolNotFound as error:
        return str(error)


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

    provider_err = _provider_binary_blocker(provider)
    if provider_err:
        blockers.append(provider_err)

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

    blockers.extend(_state_dir_blockers(state_dir, require_private=True))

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


def _emit(payload: Dict[str, Any], as_json: bool, text_line: Optional[str], stream: Any = None) -> None:
    target = stream if stream is not None else sys.stdout
    if as_json:
        print(json.dumps(payload, sort_keys=True), flush=True)
    elif text_line:
        print(text_line, file=target, flush=True)


def _log_line(now_iso: str, message: str) -> str:
    return f"{now_iso} {_NAME}: {message}"


class _WatchdogInterrupted(BaseException):
    def __init__(self, signum: int) -> None:
        super().__init__(signum)
        self.signum = signum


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
    timeout_s = _restart_timeout_seconds(provider)

    try:
        child = subprocess.Popen(
            cmd,
            cwd=str(root),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=exe.child_console_flags(),
        )
    except OSError as error:
        return 1, "", f"failed to execute restart-root: {error}"

    interrupted: List[int] = []
    previous_handlers: Dict[int, Any] = {}

    def _forward_signal(signum: int, _frame: Any) -> None:
        if interrupted:
            return
        interrupted.append(signum)
        raise _WatchdogInterrupted(signum)

    for sig_name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, sig_name, None)
        if sig is None:
            continue
        try:
            previous_handlers[sig] = signal.signal(sig, _forward_signal)
        except (OSError, ValueError):
            pass

    try:
        try:
            stdout, stderr = child.communicate(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            child.terminate()
            try:
                child.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate()
            return 1, "", f"restart-root timed out after {timeout_s}s"
        except _WatchdogInterrupted as exc:
            try:
                child.terminate()
            except OSError:
                pass
            try:
                child.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                try:
                    child.kill()
                except OSError:
                    pass
                child.communicate()
            raise SystemExit(128 + exc.signum)
        return child.returncode, stdout, stderr
    finally:
        if child.poll() is None:
            try:
                child.terminate()
            except OSError:
                pass
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                try:
                    child.kill()
                except OSError:
                    pass
                child.wait()
        for sig, handler in previous_handlers.items():
            try:
                signal.signal(sig, handler)
            except (OSError, ValueError):
                pass


def _backoff_seconds(cooldown: int, max_backoff: int, count: int) -> int:
    if cooldown <= 0:
        return 0
    effective_max = max(max_backoff, cooldown)
    exponent = min(max(count - 1, 0), _MAX_EXPONENT)
    return min(effective_max, cooldown * (2 ** exponent))


def _active_next_eligible(state: Dict[str, Any], now: float, max_window: int) -> Optional[float]:
    """Return ``next_eligible_epoch`` if active, ignoring corrupted or far-future (backwards-clock) values."""
    next_eligible = _safe_epoch(state.get("next_eligible_epoch"))
    if next_eligible is None:
        return None
    remaining = next_eligible - now
    if remaining <= 0:
        return None
    if max_window > 0 and remaining > max_window:
        return None
    return next_eligible


def _stability_seconds(cooldown: int) -> int:
    return min(_STABILITY_MAX_S, max(_STABILITY_MIN_S, cooldown))


def _perform_check(
    root: Path,
    state_dir: Path,
    provider: str,
    channel: Optional[str],
    grace_period: int,
    cooldown: int,
    max_backoff: int,
    dry_run: bool,
    verbose: bool,
    as_json: bool,
) -> int:
    now = _now_epoch()
    now_iso = _iso(now)
    effective_max = max(max_backoff, cooldown)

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
        _emit(payload, as_json, _log_line(now_iso, "disabled; skipping check") if verbose else None)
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
            "root_connected": probe["root_connected"],
            "dry_run": dry_run,
        }
        _emit(payload, as_json, _log_line(now_iso, f"Router gateway is '{probe['gateway']}' (not ready); skipping restart"))
        return 0

    state = _load_state(state_dir)
    prev_failures = _safe_non_negative_int(state.get("consecutive_failures"))
    recent_restarts = [
        ts for ts in _safe_epoch_list(state.get("recent_restarts"))
        if ts <= now and (now - ts) <= _FLAP_WINDOW_S
    ]

    if probe["root_connected"]:
        changed = False
        backoff_reset = False

        if state.get("disconnected_since_epoch") is not None or state.get("disconnected_since_at") is not None:
            state["disconnected_since_epoch"] = None
            state["disconnected_since_at"] = None
            changed = True

        # Keep an active post-restart cooldown intact so a flapping root cannot
        # bypass `--cooldown` just by surviving a single poll interval.
        active_cooldown = _active_next_eligible(state, now, effective_max)
        if state.get("next_eligible_epoch") is not None and active_cooldown is None:
            state["next_eligible_epoch"] = None
            state["next_eligible_at"] = None
            changed = True

        # Reset failure/flap counters once root is healthy past the stability window
        # (or whenever it recovered from failed restart attempts).
        last_restart_epoch = _safe_epoch(state.get("last_restart_epoch"))
        stable = (
            last_restart_epoch is None
            or now < last_restart_epoch
            or (now - last_restart_epoch) >= _stability_seconds(cooldown)
        )
        if prev_failures != 0 or state.get("last_error") is not None:
            state["consecutive_failures"] = 0
            state["last_error"] = None
            if active_cooldown is not None and state.get("last_outcome") == "restart_failed":
                state["next_eligible_epoch"] = None
                state["next_eligible_at"] = None
            backoff_reset = True
            changed = True
        if stable and recent_restarts:
            recent_restarts = []
            state["recent_restarts"] = []
            backoff_reset = True
            changed = True
        elif state.get("recent_restarts") != recent_restarts and state.get("recent_restarts") is not None:
            state["recent_restarts"] = recent_restarts
            changed = True

        if changed and not dry_run:
            state["last_outcome"] = "root_connected"
            state["last_outcome_at"] = now_iso
            _save_state(state_dir, state)

        payload = {
            "action": "root_connected",
            "disabled": False,
            "restarted": False,
            "router_reachable": True,
            "gateway": probe["gateway"],
            "root_connected": True,
            "backoff_reset": backoff_reset and not dry_run,
            "dry_run": dry_run,
        }
        _emit(payload, as_json, _log_line(now_iso, "root is connected; nothing to do") if verbose else None)
        return 0

    # Root is disconnected while Router gateway is ready.
    # Enforce grace period so a briefly reconnecting or booting root is never killed.
    if grace_period > 0:
        disconnected_since = _safe_epoch(state.get("disconnected_since_epoch"))
        if disconnected_since is None or now < disconnected_since:
            disconnected_since = now
            if not dry_run:
                state["disconnected_since_epoch"] = disconnected_since
                state["disconnected_since_at"] = now_iso
                state["last_outcome"] = "grace_period"
                state["last_outcome_at"] = now_iso
                _save_state(state_dir, state)
        elapsed = now - disconnected_since
        if elapsed < grace_period:
            remaining = max(1, int(math.ceil(grace_period - elapsed)))
            payload = {
                "action": "grace_period",
                "disabled": False,
                "restarted": False,
                "router_reachable": True,
                "gateway": probe["gateway"],
                "root_connected": False,
                "disconnected_since_at": _iso(disconnected_since),
                "grace_remaining_seconds": remaining,
                "dry_run": dry_run,
            }
            _emit(
                payload,
                as_json,
                _log_line(now_iso, f"root disconnected; waiting out grace period ({remaining}s remaining)"),
            )
            return 0

    next_eligible = _active_next_eligible(state, now, effective_max)
    if next_eligible is not None:
        remaining = max(1, int(round(next_eligible - now)))
        payload = {
            "action": "cooling_down",
            "disabled": False,
            "restarted": False,
            "router_reachable": True,
            "gateway": probe["gateway"],
            "root_connected": False,
            "consecutive_failures": prev_failures,
            "recent_restarts_count": len(recent_restarts),
            "next_eligible_at": _iso(next_eligible),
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

    if rc == 0:
        recent_restarts.append(finished)
        flap_delay = _backoff_seconds(cooldown, max_backoff, len(recent_restarts))
        next_epoch = (finished + flap_delay) if flap_delay > 0 else None
        post_probe = _probe_router(root)
        state.update({
            "consecutive_failures": 0,
            "recent_restarts": recent_restarts,
            "disconnected_since_epoch": None,
            "disconnected_since_at": None,
            "last_attempt_at": finished_iso,
            "last_attempt_epoch": finished,
            "last_restart_at": finished_iso,
            "last_restart_epoch": finished,
            "last_outcome": "restarted",
            "last_outcome_at": finished_iso,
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
            "router_reachable": post_probe["router_reachable"],
            "gateway": post_probe["gateway"] or probe["gateway"],
            "root_connected": post_probe["root_connected"],
            "provider": provider,
            "channel": channel,
            "consecutive_failures": 0,
            "recent_restarts_count": len(recent_restarts),
            "cooldown_seconds": flap_delay,
            "next_eligible_at": state["next_eligible_at"],
            "dry_run": False,
        }
        _emit(payload, as_json, _log_line(finished_iso, f"restarted root ({provider}, cooldown {flap_delay}s)"))
        return 0

    failures = prev_failures + 1
    backoff_s = _backoff_seconds(cooldown, max_backoff, failures)
    next_epoch = (finished + backoff_s) if backoff_s > 0 else None
    error_summary = _summarize_error(stderr, stdout, rc)
    state.update({
        "consecutive_failures": failures,
        "recent_restarts": recent_restarts,
        "last_attempt_at": finished_iso,
        "last_attempt_epoch": finished,
        "last_outcome": "restart_failed",
        "last_outcome_at": finished_iso,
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


def _open_lock_file(lock_file: Path) -> Any:
    if WIN32:
        return lock_file.open("a+b")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(lock_file, flags, 0o600)
    try:
        os.fchmod(fd, 0o600)
        return os.fdopen(fd, "r+b")
    except Exception:
        os.close(fd)
        raise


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

    dir_blockers = _state_dir_blockers(state_dir, require_private=False)
    if dir_blockers:
        print(f"ccdm: {dir_blockers[0]}", file=sys.stderr, flush=True)
        return 2

    root = _launch.repo_root()

    if args.dry_run or _is_disabled(state_dir):
        return _perform_check(
            root=root,
            state_dir=state_dir,
            provider=args.provider,
            channel=args.channel,
            grace_period=args.grace_period,
            cooldown=args.cooldown,
            max_backoff=args.max_backoff,
            dry_run=args.dry_run,
            verbose=args.verbose,
            as_json=args.json,
        )

    try:
        private_fs.ensure_private_dir(state_dir)
        handle = _open_lock_file(_lock_path(state_dir))
    except OSError as error:
        print(f"ccdm: unable to prepare root-watchdog state directory: {error}", file=sys.stderr, flush=True)
        return 2

    with handle:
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
                grace_period=args.grace_period,
                cooldown=args.cooldown,
                max_backoff=args.max_backoff,
                dry_run=False,
                verbose=args.verbose,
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
    disabled = _is_disabled(state_dir)
    next_eligible = _active_next_eligible(state, now, _MAX_SECONDS)
    recent_restarts = [
        ts for ts in _safe_epoch_list(state.get("recent_restarts"))
        if ts <= now and (now - ts) <= _FLAP_WINDOW_S
    ]
    return {
        "enabled": not disabled,
        "disabled": disabled,
        "state_dir": str(state_dir),
        "router_reachable": probe["router_reachable"],
        "gateway": probe["gateway"],
        "gateway_ready": probe["gateway_ready"],
        "root_connected": probe["root_connected"],
        "consecutive_failures": _safe_non_negative_int(state.get("consecutive_failures")),
        "recent_restarts_count": len(recent_restarts),
        "cooling_down": next_eligible is not None,
        "disconnected_since_at": state.get("disconnected_since_at"),
        "last_attempt_at": state.get("last_attempt_at"),
        "last_restart_at": state.get("last_restart_at"),
        "last_outcome": state.get("last_outcome"),
        "last_outcome_at": state.get("last_outcome_at") or state.get("last_attempt_at"),
        "last_error": state.get("last_error"),
        "next_eligible_at": _iso(next_eligible) if next_eligible is not None else None,
        "provider": state.get("provider"),
        "channel": state.get("channel"),
    }


def _cmd_status(args: argparse.Namespace) -> int:
    try:
        state_dir = _state_dir(args.state_dir)
    except ValueError as error:
        print(f"ccdm: {error}", file=sys.stderr, flush=True)
        return 2
    dir_blockers = _state_dir_blockers(state_dir, require_private=False)
    if dir_blockers:
        print(f"ccdm: {dir_blockers[0]}", file=sys.stderr, flush=True)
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
        if payload["disconnected_since_at"]:
            print(f"disconnected_since_at: {payload['disconnected_since_at']}")
        if payload["last_outcome"]:
            print(f"last_outcome: {payload['last_outcome']} (at {payload['last_outcome_at'] or 'unknown'})")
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
    dir_blockers = _state_dir_blockers(state_dir, require_private=False)
    if dir_blockers:
        print(f"ccdm: {dir_blockers[0]}", file=sys.stderr, flush=True)
        return 2
    try:
        private_fs.ensure_private_dir(state_dir)
        private_fs.write_private(_disabled_path(state_dir), "")
    except OSError as error:
        print(f"ccdm: unable to disable root-watchdog: {error}", file=sys.stderr, flush=True)
        return 2
    payload = _status_payload(_launch.repo_root(), state_dir)
    _emit(payload, args.json, f"root-watchdog disabled (marker: {_disabled_path(state_dir)})")
    return 0


def _cmd_enable(args: argparse.Namespace) -> int:
    try:
        state_dir = _state_dir(args.state_dir)
    except ValueError as error:
        print(f"ccdm: {error}", file=sys.stderr, flush=True)
        return 2
    dir_blockers = _state_dir_blockers(state_dir, require_private=True)
    if dir_blockers:
        print(f"ccdm: {dir_blockers[0]}", file=sys.stderr, flush=True)
        return 2
    try:
        _disabled_path(state_dir).unlink(missing_ok=True)
    except OSError as error:
        print(f"ccdm: unable to enable root-watchdog: {error}", file=sys.stderr, flush=True)
        return 2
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
            "`scripts/ccdm restart-root` when the Router gateway is ready and no root session "
            "has been connected past the grace period."
        ),
    )
    verbs = parser.add_subparsers(title="commands", metavar="<command>", dest="root_watchdog_command", required=True)

    check = verbs.add_parser("check", help="check whether root is connected and restart it if missing")
    check.add_argument("--provider", choices=("claude", "codex"), default="claude", help="root provider to launch (default: claude)")
    check.add_argument("--channel", default=None, help="root Codex channel id (only valid with --provider codex)")
    check.add_argument("--grace-period", type=_non_negative_seconds, default=_DEFAULT_GRACE_PERIOD_S,
                       help=f"seconds root must remain disconnected before restarting (default: {_DEFAULT_GRACE_PERIOD_S})")
    check.add_argument("--cooldown", type=_non_negative_seconds, default=_DEFAULT_COOLDOWN_S,
                       help=f"minimum seconds between restart attempts (default: {_DEFAULT_COOLDOWN_S})")
    check.add_argument("--max-backoff", type=_non_negative_seconds, default=_DEFAULT_MAX_BACKOFF_S,
                       help=f"maximum backoff seconds after repeated failures or flapping (default: {_DEFAULT_MAX_BACKOFF_S})")
    check.add_argument("--state-dir", default=None, help="override the private watchdog state directory")
    check.add_argument("--dry-run", action="store_true", help="report what would happen without restarting or writing state")
    check.add_argument("--verbose", action="store_true", help="log steady-state connected/disabled ticks in text mode")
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
