"""`ccdm peer label|channel|add|remove|list`: manage this machine's Peer Machine settings."""

from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from .list import REGISTRY, _read_registry, fail

_REGISTRY_UPDATE_SCRIPT = Path(__file__).resolve().parents[2] / "registry-update.py"
_LABEL_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")
_PEER_ID_RE = re.compile(r"[\w-]+")


def _is_valid_label(value: Any) -> bool:
    return isinstance(value, str) and bool(_LABEL_RE.fullmatch(value))


def _legacy_label(value: Any) -> Optional[str]:
    if value is None or _is_valid_label(value):
        return None
    if isinstance(value, str):
        return value if value.strip() != "" else None
    return str(value)


def _is_discord_id(value: Any) -> bool:
    return isinstance(value, str) and bool(value) and value.isascii() and value.isdigit()


def _existing_id_str(value: Any) -> Optional[str]:
    if isinstance(value, str) and value.strip() != "":
        return value
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return str(value)
    return None


def _existing_peer_id_str(value: Any) -> Optional[str]:
    if isinstance(value, str) and bool(_PEER_ID_RE.fullmatch(value)):
        return value
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return str(value)
    return None


class _CommandError(Exception):
    """A validation or registry problem reported as `ccdm: …` with exit 1."""


class _NoChange(Exception):
    """Sentinel raised inside a locked updater when nothing in registry.json changed."""


def _load_registry_update() -> Any:
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("ccdm_registry_update", str(_REGISTRY_UPDATE_SCRIPT))
    if spec is None or spec.loader is None:
        fail(f"could not load {_REGISTRY_UPDATE_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _locked_update(updater: Callable[[Dict[str, Any]], None]) -> bool:
    """Run `updater(registry)` under the shared registry lock; False if `_NoChange`."""
    registry_update = _load_registry_update()
    try:
        registry_update.update_registry(str(REGISTRY), updater)
    except _NoChange:
        return False
    except _CommandError as error:
        fail(str(error))
    except FileNotFoundError:
        fail(f"registry.json not found at {REGISTRY}")
    except ValueError as error:
        fail(f"registry.json is invalid JSON: {error}")
    except (TimeoutError, OSError) as error:
        fail(str(error))
    return True


def _label(args: argparse.Namespace) -> int:
    label = args.label
    if not _is_valid_label(label):
        fail(f"invalid machine label {label!r}: must match ^[a-z0-9][a-z0-9-]{{0,31}}$")

    def apply(registry: Dict[str, Any]) -> None:
        if not isinstance(registry, dict):
            raise _CommandError("registry.json top level must be a JSON object")
        peers = registry.get("peers")
        if peers is not None and not isinstance(peers, dict):
            raise _CommandError("peers must be an object keyed by peer label")
        if isinstance(peers, dict) and label in peers:
            raise _CommandError(f"machine label {label!r} is already used by a peer")
        machine = registry.get("machine")
        if machine is not None and not isinstance(machine, dict):
            raise _CommandError("machine must be an object")
        if isinstance(machine, dict) and machine.get("label") == label:
            raise _NoChange()
        if machine is None:
            registry["machine"] = {"label": label}
        else:
            machine["label"] = label

    changed = _locked_update(apply)
    if changed:
        print(f"Machine label set to {label}")
    else:
        print(f"Machine label is already {label}")
    return 0


def _channel(args: argparse.Namespace) -> int:
    channel_id = args.channel_id
    if not _is_discord_id(channel_id):
        fail(f"invalid Peer Channel ID {channel_id!r}: must be a Discord ID (digits only)")

    def apply(registry: Dict[str, Any]) -> None:
        if not isinstance(registry, dict):
            raise _CommandError("registry.json top level must be a JSON object")
        machine = registry.get("machine")
        if machine is not None:
            if not isinstance(machine, dict):
                raise _CommandError("machine must be an object")
            own_label = machine.get("label")
            if not _is_valid_label(own_label):
                legacy = _legacy_label(own_label)
                if legacy is not None:
                    raise _CommandError(
                        f"machine.label {legacy!r} is not a valid peer label; "
                        "run `scripts/ccdm peer label <label>` first"
                    )
                raise _CommandError("machine label is not set; run `scripts/ccdm peer label <label>` first")
        root_channels = registry.get("root_channels")
        if isinstance(root_channels, list):
            for entry in root_channels:
                if _existing_id_str(entry) == channel_id:
                    raise _CommandError(f"channel {channel_id} is already a root channel")
        projects = registry.get("projects")
        if isinstance(projects, dict):
            for project_name, project_entry in projects.items():
                if isinstance(project_entry, dict) and _existing_id_str(project_entry.get("channel_id")) == channel_id:
                    raise _CommandError(f"channel {channel_id} is already project {project_name}'s channel")
        if isinstance(registry.get("peer_channel_id"), str) and registry.get("peer_channel_id") == channel_id:
            raise _NoChange()
        registry["peer_channel_id"] = channel_id

    changed = _locked_update(apply)
    if changed:
        print(f"Peer Channel set to {channel_id}")
    else:
        print(f"Peer Channel is already {channel_id}")
    return 0


def _add(args: argparse.Namespace) -> int:
    label = args.label
    bot_user_id = args.bot_user_id
    if not _is_valid_label(label):
        fail(f"invalid peer label {label!r}: must match ^[a-z0-9][a-z0-9-]{{0,31}}$")
    if not _is_discord_id(bot_user_id):
        fail(f"invalid bot user ID {bot_user_id!r}: must be a Discord ID (digits only)")
    existed = False

    def apply(registry: Dict[str, Any]) -> None:
        nonlocal existed
        if not isinstance(registry, dict):
            raise _CommandError("registry.json top level must be a JSON object")
        machine = registry.get("machine")
        if machine is not None and not isinstance(machine, dict):
            raise _CommandError("machine must be an object")
        own_label = machine.get("label") if isinstance(machine, dict) else None
        has_label = _is_valid_label(own_label)
        legacy = _legacy_label(own_label)
        has_channel = _existing_peer_id_str(registry.get("peer_channel_id")) is not None
        if not has_label and not has_channel:
            if legacy is not None:
                raise _CommandError(
                    f"machine.label {legacy!r} is not a valid peer label and Peer Channel is not set; "
                    "run `scripts/ccdm peer label <label>` and `scripts/ccdm peer channel <channel_id>` first"
                )
            raise _CommandError(
                "machine label and Peer Channel are not set; "
                "run `scripts/ccdm peer label <label>` and `scripts/ccdm peer channel <channel_id>` first"
            )
        if not has_label:
            if legacy is not None:
                raise _CommandError(
                    f"machine.label {legacy!r} is not a valid peer label; "
                    "run `scripts/ccdm peer label <label>` first"
                )
            raise _CommandError("machine label is not set; run `scripts/ccdm peer label <label>` first")
        if not has_channel:
            raise _CommandError("Peer Channel is not set; run `scripts/ccdm peer channel <channel_id>` first")
        if label == own_label:
            raise _CommandError(f"peer label {label!r} must not equal this machine's label ({own_label!r})")
        peers = registry.get("peers")
        if peers is not None and not isinstance(peers, dict):
            raise _CommandError("peers must be an object keyed by peer label")
        if isinstance(peers, dict):
            for other_label, other_entry in peers.items():
                if other_label == label:
                    continue
                if isinstance(other_entry, dict) and _existing_id_str(other_entry.get("bot_user_id")) == bot_user_id:
                    raise _CommandError(f"bot user ID {bot_user_id} is already recorded under peer {other_label!r}")
        existing = peers.get(label) if isinstance(peers, dict) else None
        if existing is not None and not isinstance(existing, dict):
            raise _CommandError(f"peers.{label} must be an object")
        if isinstance(existing, dict) and isinstance(existing.get("bot_user_id"), str) and existing.get("bot_user_id") == bot_user_id:
            raise _NoChange()
        existed = isinstance(existing, dict)
        if peers is None:
            registry["peers"] = {}
            peers = registry["peers"]
        if isinstance(existing, dict):
            existing["bot_user_id"] = bot_user_id
        else:
            peers[label] = {"bot_user_id": bot_user_id}

    changed = _locked_update(apply)
    if not changed:
        print(f"Peer {label} is already recorded (bot_user_id={bot_user_id})")
    elif existed:
        print(f"Updated peer {label} (bot_user_id={bot_user_id})")
    else:
        print(f"Added peer {label} (bot_user_id={bot_user_id})")
    return 0


def _remove(args: argparse.Namespace) -> int:
    label = args.label
    prefix = f"{label}:"
    stale_grants: List[Tuple[str, str]] = []
    stale_accepts: List[Tuple[str, str]] = []

    def apply(registry: Dict[str, Any]) -> None:
        if not isinstance(registry, dict):
            raise _CommandError("registry.json top level must be a JSON object")
        peers = registry.get("peers")
        if peers is not None and not isinstance(peers, dict):
            raise _CommandError("peers must be an object keyed by peer label")
        if not isinstance(peers, dict) or label not in peers:
            raise _NoChange()
        peers.pop(label)
        if not peers:
            registry.pop("peers", None)
        projects = registry.get("projects")
        if isinstance(projects, dict):
            for project_name, entry in projects.items():
                if not isinstance(entry, dict):
                    continue
                targets = entry.get("agent_message_targets")
                if isinstance(targets, list):
                    for item in dict.fromkeys(t for t in targets if isinstance(t, str) and t.startswith(prefix)):
                        stale_grants.append((project_name, item))
                accepts = entry.get("agent_message_accepts")
                if isinstance(accepts, list):
                    for item in dict.fromkeys(a for a in accepts if isinstance(a, str) and a.startswith(prefix)):
                        stale_accepts.append((item, project_name))

    changed = _locked_update(apply)
    if not changed:
        print(f"Nothing to remove: peer {label} is not recorded.")
        return 0
    print(f"Removed peer {label}")
    if stale_grants:
        print(f"Stale Agent Message Grants still naming {prefix}:")
        for source, target in stale_grants:
            print(f"  {source} -> {target}")
    if stale_accepts:
        print(f"Stale Agent Message Accepts still naming {prefix}:")
        for source, target in stale_accepts:
            print(f"  {source} => {target} (accept)")
    return 0


def _read_registry_object() -> Dict[str, Any]:
    try:
        data = json.loads(_read_registry())
    except FileNotFoundError:
        fail(f"registry.json not found at {REGISTRY}")
    except ValueError as error:
        fail(f"registry.json is invalid JSON: {error}")
    except OSError as error:
        fail(str(error))
    if not isinstance(data, dict):
        fail("registry.json top level must be a JSON object")
    return data


def _list(args: argparse.Namespace) -> int:
    data = _read_registry_object()
    machine = data.get("machine")
    if machine is not None and not isinstance(machine, dict):
        fail("machine must be an object")
    raw_label = machine.get("label") if isinstance(machine, dict) else None
    label = raw_label if _is_valid_label(raw_label) else None
    legacy = _legacy_label(raw_label)

    raw_channel = data.get("peer_channel_id")
    if raw_channel is None:
        channel_id: Optional[str] = None
    else:
        channel_id = _existing_peer_id_str(raw_channel)
        if channel_id is None:
            fail("peer_channel_id must be a Discord ID")

    raw_peers = data.get("peers")
    if raw_peers is not None and not isinstance(raw_peers, dict):
        fail("peers must be an object keyed by peer label")
    peers_out: List[Dict[str, Optional[str]]] = []
    if isinstance(raw_peers, dict):
        for peer_label, entry in raw_peers.items():
            if not isinstance(entry, dict):
                fail(f"peers.{peer_label} must be an object")
            peers_out.append({
                "label": peer_label,
                "bot_user_id": _existing_peer_id_str(entry.get("bot_user_id")),
            })

    if args.as_json:
        payload: Dict[str, Any] = {"label": label}
        if legacy is not None:
            payload["legacy_label"] = legacy
        payload["channel_id"] = channel_id
        payload["peers"] = peers_out
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0

    print(f"label: {label if label is not None else 'none'}")
    if legacy is not None:
        print(
            f"legacy machine label {json.dumps(legacy)} is not a peer label; "
            "run scripts/ccdm peer label <label> before setting up a peer"
        )
    print(f"channel: {channel_id if channel_id is not None else 'none'}")
    if not peers_out:
        print("peers: none")
    else:
        print("peers:")
        for peer in peers_out:
            bot_id = peer["bot_user_id"] if peer["bot_user_id"] is not None else "-"
            print(f"  {peer['label']}  bot_user_id={bot_id}")
    return 0


def register(subparsers: argparse._SubParsersAction) -> None:
    parser = subparsers.add_parser("peer", help="Manage this machine's Peer Machine settings.")
    verbs = parser.add_subparsers(
        title="commands", metavar="<command>", dest="peer_command", required=True
    )
    label_parser = verbs.add_parser("label", help="Set this machine's Peer Machine label.")
    label_parser.add_argument("label", metavar="<label>", help="Machine label (^[a-z0-9][a-z0-9-]{0,31}$).")
    label_parser.set_defaults(func=_label)

    channel_parser = verbs.add_parser("channel", help="Set the Peer Channel ID.")
    channel_parser.add_argument("channel_id", metavar="<channel_id>", help="Discord channel ID of the Peer Channel.")
    channel_parser.set_defaults(func=_channel)

    add_parser = verbs.add_parser("add", help="Record a Peer Machine by label and root bot user ID.")
    add_parser.add_argument("label", metavar="<label>", help="Peer Machine label.")
    add_parser.add_argument("bot_user_id", metavar="<bot_user_id>", help="Peer Machine's root bot Discord user ID.")
    add_parser.set_defaults(func=_add)

    remove_parser = verbs.add_parser("remove", help="Remove a recorded Peer Machine.")
    remove_parser.add_argument("label", metavar="<label>", help="Peer Machine label to remove.")
    remove_parser.set_defaults(func=_remove)

    list_parser = verbs.add_parser("list", help="Show this machine's label, Peer Channel, and recorded peers.")
    list_parser.add_argument("--json", dest="as_json", action="store_true", help="Print a JSON object.")
    list_parser.set_defaults(func=_list)
