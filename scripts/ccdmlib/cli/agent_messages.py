"""`ccdm agent-messages allow|accept|revoke|list|policy|log`: manage Agent Message Grants, Accepts, Policy and inspect history."""

from __future__ import annotations

import argparse
from datetime import datetime
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from ..platform.paths import state_root
from ._registry import (
    CommandError,
    NoChange,
    PEER_LABEL_RE,
    is_valid_peer_label,
    locked_update,
    read_registry_json,
)
from .list import fail

_LEDGER_FILENAME = "agent-messages.jsonl"
_LEDGER_VERSION = 1
_DEFAULT_LOG_LIMIT = 50
_KNOWN_RECORD_TYPES = frozenset((
    "request",
    "refusal",
    "post",
    "post_chunk",
    "delivery",
    "ack",
    "reply",
    "expired",
    "failed",
    "mark",
    "peer_post_part",
    "peer_expiry",
    "peer_mark",
    "pending_approval",
    "approval_decision",
))
_VALID_OPS = frozenset(("agent_request", "agent_reply"))
_VALID_POST_KINDS = frozenset(("request", "reply", "approval"))
_VALID_POST_SIDES = frozenset(("sender", "receiver"))
_VALID_DELIVERY_KINDS = frozenset(("request", "reply", "notice"))
_VALID_PEER_MARK_DIRECTIONS = frozenset(("placed", "received"))
_VALID_APPROVAL_DECISIONS = frozenset(("approved", "denied", "expired", "failed"))
_POLICY_KEYS = ("allow_all_local", "allow_all_peers")
_BAD_PEER_PROJECT_RE = re.compile(r"[\s/]")


def _targets_list(project: str, entry: Dict[str, Any]) -> List[str]:
    raw = entry.get("agent_message_targets")
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(item, str) and item.strip() != "" for item in raw):
        raise CommandError(f"project {project}: agent_message_targets must be a list of non-empty strings")
    return list(raw)


def _accepts_list(project: str, entry: Dict[str, Any]) -> List[str]:
    raw = entry.get("agent_message_accepts")
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(item, str) and item.strip() != "" for item in raw):
        raise CommandError(f"project {project}: agent_message_accepts must be a list of non-empty strings")
    return list(raw)


def _is_remote(entry: Dict[str, Any]) -> bool:
    return str(entry.get("path") or "").startswith("remote:")


def _guest_count(entry: Dict[str, Any]) -> int:
    guests = entry.get("guest_user_ids")
    return len(guests) if isinstance(guests, list) else 0


def _parse_peer_pair(value: Any) -> Optional[Tuple[str, str]]:
    if not isinstance(value, str):
        return None
    colon = value.find(":")
    if colon <= 0 or colon != value.rfind(":"):
        return None
    label = value[:colon]
    project = value[colon + 1 :]
    if not PEER_LABEL_RE.fullmatch(label):
        return None
    if not project or project == "root" or _BAD_PEER_PROJECT_RE.search(project):
        return None
    return label, project


def _own_label(registry: Dict[str, Any]) -> Optional[str]:
    machine = registry.get("machine")
    if isinstance(machine, dict):
        label = machine.get("label")
        if is_valid_peer_label(label):
            return label
    return None


def _check_own_label_for_peer(registry: Dict[str, Any], *, require_label: bool = False) -> Optional[str]:
    if "machine" not in registry:
        if require_label:
            raise CommandError("machine label is not set; run `scripts/ccdm peer label <label>` first")
        return None
    machine = registry["machine"]
    if not isinstance(machine, dict):
        raise CommandError("machine must be an object")
    label = machine.get("label")
    if is_valid_peer_label(label):
        return label
    if label is not None and (not isinstance(label, str) or label.strip() != ""):
        raise CommandError(
            f"machine.label {label!r} is not a valid peer label; "
            "run `scripts/ccdm peer label <label>` first"
        )
    raise CommandError("machine label is not set; run `scripts/ccdm peer label <label>` first")


def _validate_peer_pair(registry: Dict[str, Any], raw: str, *, for_accept: bool = False) -> Tuple[str, str]:
    pair = _parse_peer_pair(raw)
    if pair is None:
        raise CommandError(f"malformed peer project {raw!r}: expected <label>:<project>")
    label, project = pair
    own = _check_own_label_for_peer(registry, require_label=for_accept)
    if own is not None and label == own:
        hint = "local projects do not use accept" if for_accept else "omit the label for a local project"
        raise CommandError(f"peer label {label!r} is this machine's own label; {hint}")
    peers = registry.get("peers")
    if not isinstance(peers, dict) or label not in peers:
        raise CommandError(f"unknown peer: {label}")
    return label, project


def _allow(args: argparse.Namespace) -> int:
    source = args.source
    target = args.target
    guest_count = 0
    peer_label: Optional[str] = None
    peer_project: Optional[str] = None
    machine_label: Optional[str] = None

    def apply(registry: Dict[str, Any]) -> None:
        nonlocal guest_count, peer_label, peer_project, machine_label
        projects = registry.get("projects")
        if not isinstance(projects, dict):
            raise CommandError("registry.json has no projects object")
        from_entry = projects.get(source)
        if not isinstance(from_entry, dict):
            raise CommandError(f"unknown project: {source}")
        if _is_remote(from_entry):
            raise CommandError(f"remote project cannot send Agent Requests: {source}")
        if ":" in target:
            peer_label, peer_project = _validate_peer_pair(registry, target)
            machine_label = _own_label(registry)
        else:
            to_entry = projects.get(target)
            if not isinstance(to_entry, dict):
                raise CommandError(f"unknown project: {target}")
            if _is_remote(to_entry):
                raise CommandError(f"remote project cannot receive Agent Requests: {target}")
        guest_count = _guest_count(from_entry)
        targets = _targets_list(source, from_entry)
        if target in targets:
            raise NoChange()
        from_entry["agent_message_targets"] = [*targets, target]

    changed = locked_update(apply)
    if guest_count > 0:
        noun = "guest" if guest_count == 1 else "guests"
        print(
            f"Warning: {source} has {guest_count} {noun}; guests in {source} can trigger Agent Requests to {target}.",
            file=sys.stderr,
            flush=True,
        )
    if changed:
        print(f"Allowed Agent Requests: {source} -> {target}")
    else:
        print(f"Already allowed: {source} -> {target}")
    if peer_label is not None and peer_project is not None:
        if machine_label:
            print(
                f"Reminder: peer {peer_label} must also accept with "
                f"`scripts/ccdm agent-messages accept {machine_label}:{source} {peer_project}`."
            )
        else:
            print(f"Reminder: peer {peer_label} must also accept requests from {source} to {peer_project}.")
    return 0


def _accept(args: argparse.Namespace) -> int:
    source = args.source
    target = args.target
    peer_label: Optional[str] = None

    def apply(registry: Dict[str, Any]) -> None:
        nonlocal peer_label
        projects = registry.get("projects")
        if not isinstance(projects, dict):
            raise CommandError("registry.json has no projects object")
        to_entry = projects.get(target)
        if not isinstance(to_entry, dict):
            raise CommandError(f"unknown project: {target}")
        if _is_remote(to_entry):
            raise CommandError(f"remote project cannot receive Agent Requests: {target}")
        peer_label, _ = _validate_peer_pair(registry, source, for_accept=True)
        accepts = _accepts_list(target, to_entry)
        if source in accepts:
            raise NoChange()
        to_entry["agent_message_accepts"] = [*accepts, source]

    changed = locked_update(apply)
    if changed:
        print(f"Accepted Agent Requests: {source} => {target}")
    else:
        print(f"Already accepted: {source} => {target}")
    print(
        f"Note: this machine cannot see peer {peer_label}'s guests; "
        f"guests in {source} may be able to trigger Agent Requests to {target}."
    )
    return 0


def _revoke(args: argparse.Namespace) -> int:
    source = args.source
    target = args.target
    source_labelled = ":" in source
    target_labelled = ":" in target
    if source_labelled and target_labelled:
        fail("cannot specify a peer label on both sides of revoke")

    if source_labelled:
        def apply_accept(registry: Dict[str, Any]) -> None:
            projects = registry.get("projects")
            if not isinstance(projects, dict):
                raise CommandError("registry.json has no projects object")
            to_entry = projects.get(target)
            if not isinstance(to_entry, dict):
                raise CommandError(f"unknown project: {target}")
            accepts = _accepts_list(target, to_entry)
            remaining = [item for item in accepts if item != source]
            if len(remaining) == len(accepts):
                raise NoChange()
            if remaining:
                to_entry["agent_message_accepts"] = remaining
            else:
                to_entry.pop("agent_message_accepts", None)

        changed = locked_update(apply_accept)
        if changed:
            print(f"Revoked Agent Message Accept: {source} => {target}")
        else:
            print(f"Nothing to remove: {source} => {target} (accept) was not accepted.")
        return 0

    def apply_grant(registry: Dict[str, Any]) -> None:
        projects = registry.get("projects")
        if not isinstance(projects, dict):
            raise CommandError("registry.json has no projects object")
        from_entry = projects.get(source)
        if not isinstance(from_entry, dict):
            raise CommandError(f"unknown project: {source}")
        targets = _targets_list(source, from_entry)
        remaining = [item for item in targets if item != target]
        if len(remaining) == len(targets):
            raise NoChange()
        if remaining:
            from_entry["agent_message_targets"] = remaining
        else:
            from_entry.pop("agent_message_targets", None)

    changed = locked_update(apply_grant)
    if changed:
        print(f"Revoked Agent Requests: {source} -> {target}")
    else:
        print(f"Nothing to remove: {source} -> {target} was not allowed.")
    return 0


def _read_registry_data() -> Tuple[Dict[str, Any], Dict[str, Any]]:
    data = read_registry_json()
    projects = data.get("projects") if isinstance(data, dict) else None
    if not isinstance(projects, dict):
        fail("registry.json has no projects object")
    return data, projects


def _is_stale_peer_pair(raw: str, recorded_peers: Set[str], own_label: Optional[str]) -> bool:
    pair = _parse_peer_pair(raw)
    if pair is None:
        return True
    label, _ = pair
    return label not in recorded_peers or (own_label is not None and label == own_label)


def _read_policy(data: Dict[str, Any]) -> Dict[str, bool]:
    raw = data.get("agent_message_policy")
    if raw is None:
        return {"allow_all_local": False, "allow_all_peers": False}
    if not isinstance(raw, dict):
        raise CommandError("agent_message_policy must be an object")
    for key, value in raw.items():
        if key not in _POLICY_KEYS:
            raise CommandError(f"agent_message_policy has unknown key: {key}")
        if not isinstance(value, bool):
            raise CommandError(f"agent_message_policy.{key} must be a boolean")
    return {
        "allow_all_local": bool(raw.get("allow_all_local", False)),
        "allow_all_peers": bool(raw.get("allow_all_peers", False)),
    }


def _parse_on_off(value: Optional[str]) -> Optional[bool]:
    if value is None:
        return None
    return value == "on"


def _policy(args: argparse.Namespace) -> int:
    if args.all is not None and (args.local is not None or args.peers is not None):
        fail("--all cannot be combined with --local or --peers")

    want_local = _parse_on_off(args.all if args.all is not None else args.local)
    want_peers = _parse_on_off(args.all if args.all is not None else args.peers)

    if want_local is None and want_peers is None:
        data, _ = _read_registry_data()
        try:
            current = _read_policy(data)
        except CommandError as error:
            fail(str(error))
        if args.as_json:
            print(json.dumps(current, indent=2, ensure_ascii=False))
            return 0
        print(
            f"allow_all_local: {'on' if current['allow_all_local'] else 'off'}\n"
            f"allow_all_peers: {'on' if current['allow_all_peers'] else 'off'}"
        )
        return 0

    result: Dict[str, bool] = {}
    guest_projects: List[str] = []
    missing_peer_setup = False

    def apply(registry: Dict[str, Any]) -> None:
        nonlocal result, guest_projects, missing_peer_setup
        current = _read_policy(registry)
        updated = {
            "allow_all_local": current["allow_all_local"] if want_local is None else want_local,
            "allow_all_peers": current["allow_all_peers"] if want_peers is None else want_peers,
        }
        result = updated
        projects = registry.get("projects")
        if isinstance(projects, dict):
            guest_projects = sorted(
                name
                for name, entry in projects.items()
                if isinstance(entry, dict) and not _is_remote(entry) and _guest_count(entry) > 0
            )
        has_label = _own_label(registry) is not None
        raw_peers = registry.get("peers")
        has_peers = isinstance(raw_peers, dict) and len(raw_peers) > 0
        raw_peer_channel = registry.get("peer_channel_id")
        has_peer_channel = (
            (isinstance(raw_peer_channel, int) and not isinstance(raw_peer_channel, bool))
            or _is_non_empty_str(raw_peer_channel)
        )
        missing_peer_setup = not (has_label and has_peers and has_peer_channel)
        if updated == current and ("agent_message_policy" in registry or any(updated.values())):
            raise NoChange()
        if not updated["allow_all_local"] and not updated["allow_all_peers"]:
            if "agent_message_policy" not in registry:
                raise NoChange()
            registry.pop("agent_message_policy", None)
        else:
            registry["agent_message_policy"] = updated

    changed = locked_update(apply)
    if args.as_json:
        print(json.dumps({"changed": changed, **result}, indent=2, ensure_ascii=False))
        return 0

    status_prefix = "Updated Agent Message policy" if changed else "Agent Message policy unchanged"
    print(
        f"{status_prefix}: allow_all_local={'on' if result['allow_all_local'] else 'off'}, "
        f"allow_all_peers={'on' if result['allow_all_peers'] else 'off'}"
    )
    if result["allow_all_local"] or result["allow_all_peers"]:
        if guest_projects:
            names = ", ".join(guest_projects)
            print(
                f"Note: projects with guests ({names}) require owner approval in Discord "
                "whenever a guest triggers a policy-allowed Agent Request.",
                file=sys.stderr,
            )
    if result["allow_all_peers"]:
        if missing_peer_setup:
            print(
                "Note: cross-machine Agent Messages also need a machine label, Peer Channel, "
                "and registered peers (`scripts/ccdm peer ...`), plus `agent-messages policy --peers on` "
                "(or explicit accepts) on each receiving Peer Machine.",
                file=sys.stderr,
            )
        else:
            print(
                "Note: receiving Peer Machines also need `scripts/ccdm agent-messages policy --peers on` "
                "(or explicit accepts) to accept incoming requests.",
                file=sys.stderr,
            )
    return 0


def _list(args: argparse.Namespace) -> int:
    data, projects = _read_registry_data()
    try:
        policy = _read_policy(data)
    except CommandError as error:
        fail(str(error))
    raw_peers = data.get("peers")
    recorded_peers = set(raw_peers.keys()) if isinstance(raw_peers, dict) else set()
    own = _own_label(data)
    only: Optional[str] = args.project
    rows: List[Dict[str, Any]] = []
    for source, entry in projects.items():
        if not isinstance(entry, dict):
            continue
        try:
            targets = _targets_list(source, entry)
        except CommandError as error:
            fail(str(error))
        for target in dict.fromkeys(targets):
            if only is not None and source != only and target != only:
                continue
            if ":" in target:
                stale = _is_stale_peer_pair(target, recorded_peers, own)
            else:
                stale = target not in projects
            rows.append({"from": source, "to": target, "stale": stale})

    for project_name, entry in projects.items():
        if not isinstance(entry, dict):
            continue
        try:
            accepts = _accepts_list(project_name, entry)
        except CommandError as error:
            fail(str(error))
        for peer_source in dict.fromkeys(accepts):
            if only is not None and project_name != only and peer_source != only:
                continue
            stale = _is_stale_peer_pair(peer_source, recorded_peers, own)
            rows.append({"from": peer_source, "to": project_name, "kind": "accept", "stale": stale})

    if args.as_json:
        print(json.dumps(rows, indent=2, ensure_ascii=False))
        return 0
    if policy["allow_all_local"] or policy["allow_all_peers"]:
        print(
            f"policy: allow_all_local={'on' if policy['allow_all_local'] else 'off'}, "
            f"allow_all_peers={'on' if policy['allow_all_peers'] else 'off'}"
        )
    for row in rows:
        suffix = " (stale)" if row["stale"] else ""
        if row.get("kind") == "accept":
            print(f"{row['from']} => {row['to']} (accept){suffix}")
        else:
            print(f"{row['from']} -> {row['to']}{suffix}")
    return 0


def _ledger_path() -> Path:
    router_state = os.environ.get("CCDM_ROUTER_STATE_DIR")
    base = Path(router_state) if router_state else (state_root() / "router")
    return base / _LEDGER_FILENAME


def _is_non_empty_str(value: Any) -> bool:
    return isinstance(value, str) and value.strip() != ""


def _is_non_empty_str_list(value: Any) -> bool:
    return isinstance(value, list) and all(_is_non_empty_str(item) for item in value)


def _is_valid_iso(value: Any) -> bool:
    if not isinstance(value, str) or not value:
        return False
    normalized = f"{value[:-1]}+00:00" if value.endswith("Z") else value
    try:
        datetime.fromisoformat(normalized)
    except ValueError:
        return False
    return True


def _is_valid_conversation(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and _is_non_empty_str(value.get("project"))
        and _is_non_empty_str(value.get("provider"))
        and _is_non_empty_str(value.get("conversation_id"))
    )


def _is_valid_peer_conversation(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and _is_non_empty_str(value.get("project"))
        and _is_non_empty_str(value.get("machine"))
    )


def _is_valid_any_conversation(value: Any) -> bool:
    return _is_valid_conversation(value) or _is_valid_peer_conversation(value)


def _validate_ledger_record(record: Any) -> Optional[str]:
    if not isinstance(record, dict):
        return "record must be a JSON object"
    version = record.get("v")
    if isinstance(version, bool) or version != _LEDGER_VERSION:
        return f"unsupported ledger version: {version}"
    if not _is_valid_iso(record.get("at")):
        return "missing or invalid timestamp"
    rec_type = record.get("type")
    if not _is_non_empty_str(rec_type):
        return "missing record type"
    if rec_type not in _KNOWN_RECORD_TYPES:
        return None

    if rec_type == "request":
        if not _is_non_empty_str(record.get("request_id")):
            return "request missing request_id"
        if not _is_valid_any_conversation(record.get("from")) or not _is_valid_any_conversation(record.get("to")):
            return "request missing conversation"
        if not record["from"].get("machine") and not _is_non_empty_str(record.get("from_launch")):
            return "request missing launch"
        if not record["to"].get("machine") and not _is_non_empty_str(record.get("to_launch")):
            return "request missing launch"
        if not isinstance(record.get("text"), str):
            return "request missing text"
        depth = record.get("depth")
        if isinstance(depth, bool) or not isinstance(depth, int) or depth < 1:
            return "request invalid depth"
        if not _is_valid_iso(record.get("expires_at")):
            return "request invalid expires_at"
        if not _is_non_empty_str(record.get("idempotency_key")):
            return "request missing idempotency_key"
        if "peer_extra_part1_ids" in record and not _is_non_empty_str_list(record["peer_extra_part1_ids"]):
            return "request invalid peer_extra_part1_ids"
        return None
    if rec_type == "refusal":
        if not _is_non_empty_str(record.get("refusal_id")):
            return "refusal missing refusal_id"
        if record.get("op") not in _VALID_OPS:
            return "refusal invalid op"
        if not _is_valid_any_conversation(record.get("from")):
            return "refusal missing from"
        if not _is_non_empty_str(record.get("code")) or not isinstance(record.get("message"), str):
            return "refusal missing code or message"
        if not record["from"].get("machine") and not _is_non_empty_str(record.get("from_launch")):
            return "refusal missing key"
        if not _is_non_empty_str(record.get("idempotency_key")):
            return "refusal missing key"
        if "peer_extra_part1_ids" in record and not _is_non_empty_str_list(record["peer_extra_part1_ids"]):
            return "refusal invalid peer_extra_part1_ids"
        if "peer_part_message_ids" in record and not _is_non_empty_str_list(record["peer_part_message_ids"]):
            return "refusal invalid peer_part_message_ids"
        return None
    if rec_type == "post":
        if not _is_non_empty_str(record.get("request_id")):
            return "post missing request_id"
        if record.get("kind") not in _VALID_POST_KINDS or record.get("side") not in _VALID_POST_SIDES:
            return "post invalid kind or side"
        if not _is_non_empty_str(record.get("channel_id")):
            return "post missing channel_id"
        if "text" in record and not isinstance(record["text"], str):
            return "post invalid text"
        if "label" in record and not _is_non_empty_str(record["label"]):
            return "post invalid label"
        if "not_delivered_code" in record and not _is_non_empty_str(record["not_delivered_code"]):
            return "post invalid not_delivered_code"
        return None
    if rec_type == "post_chunk":
        if not _is_non_empty_str(record.get("request_id")):
            return "post_chunk missing request_id"
        if record.get("kind") not in _VALID_POST_KINDS or record.get("side") not in _VALID_POST_SIDES:
            return "post_chunk invalid kind or side"
        if not _is_non_empty_str(record.get("channel_id")):
            return "post_chunk missing channel_id"
        chunk_index = record.get("chunk_index")
        if isinstance(chunk_index, bool) or not isinstance(chunk_index, int) or chunk_index < 0:
            return "post_chunk invalid chunk_index"
        chunk_count = record.get("chunk_count")
        if (
            isinstance(chunk_count, bool)
            or not isinstance(chunk_count, int)
            or chunk_count < 1
            or chunk_index >= chunk_count
        ):
            return "post_chunk invalid chunk_count"
        if not _is_non_empty_str(record.get("message_id")):
            return "post_chunk missing message_id"
        return None
    if rec_type == "delivery":
        if not _is_non_empty_str(record.get("delivery_id")):
            return "delivery missing delivery_id"
        if record.get("kind") not in _VALID_DELIVERY_KINDS:
            return "delivery invalid kind"
        if not _is_non_empty_str(record.get("request_id")):
            return "delivery missing request_id"
        if not _is_valid_conversation(record.get("to")) or not _is_non_empty_str(record.get("to_launch")):
            return "delivery missing target"
        return None
    if rec_type == "ack":
        if not _is_non_empty_str(record.get("delivery_id")) or not _is_non_empty_str(record.get("request_id")):
            return "ack missing id"
        return None
    if rec_type == "reply":
        if not _is_non_empty_str(record.get("request_id")):
            return "reply missing request_id"
        if not _is_valid_any_conversation(record.get("from")) or not _is_valid_any_conversation(record.get("to")):
            return "reply missing conversation"
        if (not record["from"].get("machine") and not _is_non_empty_str(record.get("from_launch"))) or not isinstance(record.get("text"), str):
            return "reply missing body"
        if not _is_non_empty_str(record.get("idempotency_key")):
            return "reply missing idempotency_key"
        delivered = record.get("delivered_to_live_session")
        if record["to"].get("machine"):
            if "delivered_to_live_session" not in record or (
                delivered is not None and not isinstance(delivered, bool)
            ):
                return "reply missing delivered_to_live_session"
        elif not isinstance(delivered, bool):
            return "reply missing delivered_to_live_session"
        return None
    if rec_type == "expired":
        if not _is_non_empty_str(record.get("request_id")):
            return "expired missing request_id"
        if "reason" in record and not _is_non_empty_str(record["reason"]):
            return "expired invalid reason"
        return None
    if rec_type == "failed":
        if not _is_non_empty_str(record.get("request_id")):
            return "failed missing request_id"
        return None
    if rec_type == "mark":
        if not _is_non_empty_str(record.get("request_id")):
            return "mark missing request_id"
        if record.get("side") not in _VALID_POST_SIDES:
            return "mark invalid side"
        if not _is_non_empty_str(record.get("emoji")):
            return "mark missing emoji"
        return None
    if rec_type == "peer_post_part":
        if not _is_non_empty_str(record.get("request_id")):
            return "peer_post_part missing request_id"
        if record.get("kind") not in _VALID_POST_KINDS:
            return "peer_post_part invalid kind"
        if not _is_non_empty_str(record.get("channel_id")):
            return "peer_post_part missing channel_id"
        part_index = record.get("part_index")
        if isinstance(part_index, bool) or not isinstance(part_index, int) or part_index < 0:
            return "peer_post_part invalid part_index"
        part_count = record.get("part_count")
        if (
            isinstance(part_count, bool)
            or not isinstance(part_count, int)
            or part_count < 1
            or part_index >= part_count
        ):
            return "peer_post_part invalid part_count"
        if not _is_non_empty_str(record.get("message_id")):
            return "peer_post_part missing message_id"
        discord_ts = record.get("discord_timestamp")
        if discord_ts is not None and not _is_valid_iso(discord_ts):
            return "peer_post_part invalid discord_timestamp"
        return None
    if rec_type == "peer_expiry":
        if not _is_non_empty_str(record.get("request_id")):
            return "peer_expiry missing request_id"
        if not _is_valid_iso(record.get("expires_at")):
            return "peer_expiry invalid expires_at"
        if not _is_non_empty_str(record.get("part1_message_id")):
            return "peer_expiry missing part1_message_id"
        if not _is_valid_iso(record.get("part1_timestamp")):
            return "peer_expiry invalid part1_timestamp"
        return None
    if rec_type == "peer_mark":
        if not _is_non_empty_str(record.get("request_id")):
            return "peer_mark missing request_id"
        if not _is_non_empty_str(record.get("channel_id")):
            return "peer_mark missing channel_id"
        if not _is_non_empty_str(record.get("message_id")):
            return "peer_mark missing message_id"
        if not _is_non_empty_str(record.get("emoji")):
            return "peer_mark missing emoji"
        if record.get("direction") not in _VALID_PEER_MARK_DIRECTIONS:
            return "peer_mark invalid direction"
        return None
    if rec_type == "pending_approval":
        if not _is_non_empty_str(record.get("request_id")):
            return "pending_approval missing request_id"
        if not _is_valid_conversation(record.get("from")) or not _is_valid_any_conversation(record.get("to")):
            return "pending_approval missing conversation"
        if not _is_non_empty_str(record.get("from_launch")):
            return "pending_approval missing from_launch"
        if not _is_non_empty_str(record.get("raw_target")):
            return "pending_approval missing raw_target"
        if not isinstance(record.get("text"), str):
            return "pending_approval missing text"
        depth = record.get("depth")
        if isinstance(depth, bool) or not isinstance(depth, int) or depth < 1:
            return "pending_approval invalid depth"
        if not _is_valid_iso(record.get("expires_at")):
            return "pending_approval invalid expires_at"
        if not _is_non_empty_str(record.get("idempotency_key")):
            return "pending_approval missing idempotency_key"
        if "delivery_id" in record and not _is_non_empty_str(record["delivery_id"]):
            return "pending_approval invalid delivery_id"
        return None
    if rec_type == "approval_decision":
        if not _is_non_empty_str(record.get("request_id")):
            return "approval_decision missing request_id"
        if record.get("decision") not in _VALID_APPROVAL_DECISIONS:
            return "approval_decision invalid decision"
        if "delivery_id" in record and not _is_non_empty_str(record["delivery_id"]):
            return "approval_decision invalid delivery_id"
        return None
    return f"unknown record type: {rec_type}"


def _read_ledger_records(path: Path) -> Tuple[List[Dict[str, Any]], List[int]]:
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return [], []
    except OSError as error:
        fail(f"could not read agent message ledger at {path}: {error}")

    if raw == b"":
        return [], []

    has_trailing_newline = raw.endswith(b"\n")
    lines = raw.split(b"\n")
    if has_trailing_newline:
        lines.pop()

    records: List[Dict[str, Any]] = []
    skipped_lines: List[int] = []
    for index, raw_line in enumerate(lines):
        line_bytes = raw_line[:-1] if raw_line.endswith(b"\r") else raw_line
        is_unterminated_final = not has_trailing_newline and index == len(lines) - 1
        if line_bytes == b"":
            fail(f"agent message ledger invalid empty line {index + 1}")
        try:
            line = line_bytes.decode("utf-8")
            parsed = json.loads(line)
        except (UnicodeDecodeError, ValueError) as error:
            if is_unterminated_final and (line_bytes == b"{" or line_bytes.startswith(b'{"')):
                break
            fail(f"corrupt agent message ledger line {index + 1}: {error}")
        problem = _validate_ledger_record(parsed)
        if problem is not None:
            fail(f"invalid agent message ledger line {index + 1}: {problem}")
        if parsed["type"] not in _KNOWN_RECORD_TYPES:
            skipped_lines.append(index + 1)
            continue
        records.append(parsed)
    return records, skipped_lines


def _public_conversation(conv: Dict[str, Any]) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "project": conv["project"],
        "provider": conv.get("provider"),
        "conversation_id": conv.get("conversation_id"),
    }
    if conv.get("machine"):
        out["machine"] = conv["machine"]
    if conv.get("thread_id"):
        out["thread_id"] = conv["thread_id"]
        out["thread_name"] = conv.get("thread_name")
    elif conv.get("thread"):
        out["thread"] = conv["thread"]
    return out


def _normalize_emoji(emoji: str) -> str:
    return emoji.replace("\ufe0e", "").replace("\ufe0f", "")


def _format_conversation(conv: Optional[Dict[str, Any]], fallback_target: Optional[str] = None) -> str:
    if conv is None:
        return fallback_target if fallback_target else "-"
    if conv.get("machine"):
        base = f"{conv['project']}-{conv['provider']}" if conv.get("provider") else str(conv["project"])
        if conv.get("thread_id"):
            thread_label = conv.get("thread_name") or conv["thread_id"]
        else:
            thread_label = conv.get("thread")
        with_thread = f"{base} › {thread_label}" if thread_label else base
        return f"{with_thread} @ {conv['machine']}"
    if conv.get("thread_id"):
        name = conv.get("thread_name")
        if name:
            base = f"{conv['project']}/{conv['thread_id']} ({name})"
        else:
            base = f"{conv['project']}/{conv['thread_id']}"
    elif conv.get("thread"):
        base = f"{conv['project']}/{conv['thread']}"
    else:
        base = str(conv["project"])
    return base


def _build_log_entries(records: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    exchanges: Dict[str, Dict[str, Any]] = {}
    entries: List[Dict[str, Any]] = []

    for record in records:
        rec_type = record["type"]
        if rec_type == "pending_approval":
            is_outbound_peer = bool(record["to"].get("machine"))
            entry = {
                "kind": "exchange",
                "request_id": record["request_id"],
                "from": _public_conversation(record["from"]),
                "to": _public_conversation(record["to"]),
                "opened_at": record["at"],
                "expires_at": record["expires_at"],
                "ended_at": None,
                "depth": record["depth"],
                "outcome": "pending_approval",
                "peer_state": "not seen" if is_outbound_peer else None,
                "_text": record["text"],
                "_reply": None,
                "_reason": None,
            }
            exchanges[record["request_id"]] = entry
            entries.append(entry)
        elif rec_type == "approval_decision":
            exchange = exchanges.get(record["request_id"])
            if exchange is not None:
                decision = record["decision"]
                if decision == "denied":
                    exchange["outcome"] = "denied"
                    exchange["ended_at"] = record["at"]
                    exchange["_reason"] = record.get("reason") or "owner_denied"
                elif decision == "expired":
                    exchange["outcome"] = "expired"
                    exchange["ended_at"] = record["at"]
                    exchange["_reason"] = record.get("reason") or "approval_expired"
                elif decision == "failed":
                    exchange["outcome"] = "failed"
                    exchange["ended_at"] = record["at"]
                    reason = record.get("reason") or record.get("code")
                    if isinstance(reason, str) and reason:
                        exchange["_reason"] = reason
        elif rec_type == "request":
            is_outbound_peer = bool(record["to"].get("machine"))
            existing = exchanges.get(record["request_id"])
            if existing is not None and existing["outcome"] == "pending_approval":
                existing["from"] = _public_conversation(record["from"])
                existing["to"] = _public_conversation(record["to"])
                existing["expires_at"] = record["expires_at"]
                existing["depth"] = record["depth"]
                existing["outcome"] = "open"
                existing["peer_state"] = "not seen" if is_outbound_peer else None
                existing["_text"] = record["text"]
            else:
                entry = {
                    "kind": "exchange",
                    "request_id": record["request_id"],
                    "from": _public_conversation(record["from"]),
                    "to": _public_conversation(record["to"]),
                    "opened_at": record["at"],
                    "expires_at": record["expires_at"],
                    "ended_at": None,
                    "depth": record["depth"],
                    "outcome": "open",
                    "peer_state": "not seen" if is_outbound_peer else None,
                    "_text": record["text"],
                    "_reply": None,
                    "_reason": None,
                }
                exchanges[record["request_id"]] = entry
                entries.append(entry)
        elif rec_type == "peer_expiry":
            exchange = exchanges.get(record["request_id"])
            if exchange is not None:
                exchange["expires_at"] = record["expires_at"]
        elif rec_type == "peer_mark":
            if record.get("direction") == "received":
                exchange = exchanges.get(record["request_id"])
                if exchange is not None and exchange["to"].get("machine"):
                    code = record.get("code")
                    if isinstance(code, str) and code:
                        exchange["peer_state"] = code
                    elif _normalize_emoji(record["emoji"]) == "📥":
                        if exchange.get("peer_state") == "not seen":
                            exchange["peer_state"] = "received"
        elif rec_type == "reply":
            exchange = exchanges.get(record["request_id"])
            if exchange is not None:
                exchange["outcome"] = "replied"
                exchange["ended_at"] = record["at"]
                reply_from = _public_conversation(record["from"])
                if exchange["to"].get("machine") and reply_from.get("machine") == exchange["to"].get("machine"):
                    if reply_from.get("provider"):
                        exchange["to"]["provider"] = reply_from["provider"]
                    if reply_from.get("conversation_id"):
                        exchange["to"]["conversation_id"] = reply_from["conversation_id"]
                    if reply_from.get("thread_id"):
                        exchange["to"]["thread_id"] = reply_from["thread_id"]
                        exchange["to"]["thread_name"] = reply_from.get("thread_name")
                if exchange.get("peer_state") == "not seen":
                    exchange["peer_state"] = "received"
                exchange["_reply"] = {
                    "at": record["at"],
                    "from": reply_from,
                    "to": _public_conversation(record["to"]),
                    "delivered_to_live_session": record["delivered_to_live_session"],
                    "_text": record["text"],
                }
        elif rec_type == "expired":
            exchange = exchanges.get(record["request_id"])
            if exchange is not None:
                exchange["outcome"] = "expired"
                exchange["ended_at"] = record["at"]
                if isinstance(record.get("reason"), str) and record["reason"]:
                    exchange["_reason"] = record["reason"]
        elif rec_type == "failed":
            exchange = exchanges.get(record["request_id"])
            if exchange is not None:
                exchange["outcome"] = "failed"
                exchange["ended_at"] = record["at"]
                if isinstance(record.get("reason"), str) and record["reason"]:
                    exchange["_reason"] = record["reason"]
                code = record.get("code")
                if exchange["to"].get("machine") and isinstance(code, str) and code:
                    exchange["peer_state"] = code
        elif rec_type == "refusal":
            to_raw = record.get("to")
            refusal_entry: Dict[str, Any] = {
                "kind": "refusal",
                "refusal_id": record["refusal_id"],
                "request_id": record.get("request_id"),
                "op": record["op"],
                "from": _public_conversation(record["from"]),
                "to": _public_conversation(to_raw) if _is_valid_any_conversation(to_raw) else None,
                "target": record.get("target"),
                "at": record["at"],
                "outcome": "refused",
                "code": record["code"],
                "message": record["message"],
            }
            entries.append(refusal_entry)

    return entries


def _serialize_log_entry(entry: Dict[str, Any], include_text: bool) -> Dict[str, Any]:
    if entry["kind"] == "refusal":
        out: Dict[str, Any] = {
            "kind": "refusal",
            "refusal_id": entry["refusal_id"],
            "request_id": entry["request_id"],
            "op": entry["op"],
            "from": entry["from"],
            "to": entry["to"],
            "at": entry["at"],
            "outcome": "refused",
            "code": entry["code"],
            "message": entry["message"],
        }
        if entry["target"] is not None:
            out["target"] = entry["target"]
        return out

    out = {
        "kind": "exchange",
        "request_id": entry["request_id"],
        "from": entry["from"],
        "to": entry["to"],
        "opened_at": entry["opened_at"],
        "expires_at": entry["expires_at"],
        "ended_at": entry["ended_at"],
        "depth": entry["depth"],
        "outcome": entry["outcome"],
    }
    if entry.get("peer_state") is not None:
        out["peer_state"] = entry["peer_state"]
    if include_text:
        out["text"] = entry["_text"]
    if entry["_reply"] is not None:
        reply_obj: Dict[str, Any] = {
            "at": entry["_reply"]["at"],
            "from": entry["_reply"]["from"],
            "to": entry["_reply"]["to"],
            "delivered_to_live_session": entry["_reply"]["delivered_to_live_session"],
        }
        if include_text:
            reply_obj["text"] = entry["_reply"]["_text"]
        out["reply"] = reply_obj
    if entry["_reason"] is not None:
        out["reason"] = entry["_reason"]
    return out


def _format_indented_text(label: str, text: str) -> List[str]:
    text_lines = text.splitlines() or [""]
    lines = [f"  {label}: {text_lines[0]}"]
    for continuation in text_lines[1:]:
        lines.append(f"    {continuation}")
    return lines


def _format_log_entry_text(entry: Dict[str, Any], include_text: bool) -> List[str]:
    if entry["kind"] == "refusal":
        identifier = entry["request_id"] or entry["refusal_id"]
        route = f"{_format_conversation(entry['from'])} -> {_format_conversation(entry['to'], entry['target'])}"
        parts = [entry["at"], identifier, route, "refused"]
        if entry["op"] == "agent_reply":
            parts.append("op=agent_reply")
        parts.append(f"code={entry['code']}")
        return ["  ".join(parts)]

    route = f"{_format_conversation(entry['from'])} -> {_format_conversation(entry['to'])}"
    parts = [entry["opened_at"], entry["request_id"], route, entry["outcome"]]
    if entry.get("peer_state") is not None:
        parts.append(f"peer_state={entry['peer_state']}")
    if entry["outcome"] == "replied" and entry["ended_at"]:
        parts.append(f"replied_at={entry['ended_at']}")
    elif entry["outcome"] in ("expired", "failed", "denied") and entry["ended_at"]:
        parts.append(f"ended_at={entry['ended_at']}")
        if entry["_reason"]:
            parts.append(f"reason={entry['_reason']}")
    elif entry["outcome"] in ("open", "pending_approval"):
        parts.append(f"expires_at={entry['expires_at']}")
    lines = ["  ".join(parts)]
    if include_text:
        lines.extend(_format_indented_text("request", entry["_text"]))
        if entry["_reply"] is not None:
            lines.extend(_format_indented_text("reply", entry["_reply"]["_text"]))
    return lines


def _source_project(entry: Dict[str, Any]) -> str:
    from_conv = entry["from"]
    if from_conv.get("machine"):
        return f"{from_conv['machine']}:{from_conv['project']}"
    return str(from_conv["project"])


def _target_project(entry: Dict[str, Any]) -> Optional[str]:
    to_conv = entry.get("to")
    if isinstance(to_conv, dict):
        if to_conv.get("machine"):
            return f"{to_conv['machine']}:{to_conv['project']}"
        return str(to_conv["project"])
    raw_target = entry.get("target")
    if isinstance(raw_target, str) and raw_target and not raw_target.startswith(("http://", "https://")):
        return raw_target.split("/", 1)[0]
    return None


def _matches_project(entry: Dict[str, Any], project: str) -> bool:
    return _source_project(entry) == project or _target_project(entry) == project


def _filter_log_entries(
    entries: List[Dict[str, Any]],
    *,
    project: Optional[str],
    request_id: Optional[str],
    limit: int,
) -> List[Dict[str, Any]]:
    filtered = entries
    if request_id is not None:
        exchanges = [entry for entry in filtered if entry["kind"] == "exchange" and entry["request_id"] == request_id]
        if exchanges:
            filtered = exchanges[:1]
        else:
            filtered = [
                entry
                for entry in filtered
                if entry.get("request_id") == request_id or entry.get("refusal_id") == request_id
            ]
    if project is not None:
        filtered = [entry for entry in filtered if _matches_project(entry, project)]
    if len(filtered) > limit:
        filtered = filtered[-limit:]
    return filtered


def _log(args: argparse.Namespace) -> int:
    if args.limit < 1:
        fail("--limit must be a positive integer")
    records, skipped_lines = _read_ledger_records(_ledger_path())
    entries = _filter_log_entries(
        _build_log_entries(records),
        project=args.project,
        request_id=args.request_id,
        limit=args.limit,
    )
    if args.as_json:
        serialized = [_serialize_log_entry(entry, args.include_text) for entry in entries]
        print(json.dumps(serialized, indent=2, ensure_ascii=False))
    else:
        for entry in entries:
            for line in _format_log_entry_text(entry, args.include_text):
                print(line)
    if skipped_lines:
        count = len(skipped_lines)
        noun = "record" if count == 1 else "records"
        line_label = "line" if count == 1 else "lines"
        line_numbers = ", ".join(str(num) for num in skipped_lines)
        print(
            f"Note: skipped {count} unknown ledger {noun} ({line_label} {line_numbers}); "
            "the running Router refuses a ledger with unknown record types, so Agent Message sends "
            "may be failing with ledger_unavailable — check `router status` for ledger health.",
            file=sys.stderr,
            flush=True,
        )
    return 0


def register(subparsers: argparse._SubParsersAction) -> None:
    parser = subparsers.add_parser(
        "agent-messages",
        help="Manage Agent Message Grants and Accepts and inspect history.",
    )
    verbs = parser.add_subparsers(
        title="commands", metavar="<command>", dest="agent_messages_command", required=True
    )
    allow = verbs.add_parser("allow", help="Grant one project permission to send Agent Requests to another.")
    allow.add_argument("source", metavar="<from>", help="Sending project name.")
    allow.add_argument("target", metavar="<to>", help="Receiving project name or <label>:<project>.")
    allow.set_defaults(func=_allow)
    accept = verbs.add_parser("accept", help="Accept Agent Requests from a Peer Machine project into a local project.")
    accept.add_argument("source", metavar="<label>:<project>", help="Sending peer project (<label>:<project>).")
    accept.add_argument("target", metavar="<local_project>", help="Receiving local project name.")
    accept.set_defaults(func=_accept)
    revoke = verbs.add_parser("revoke", help="Revoke a local or peer Agent Message Grant or Accept.")
    revoke.add_argument("source", metavar="<from>", help="Sending project name or <label>:<project>.")
    revoke.add_argument("target", metavar="<to>", help="Receiving project name or <label>:<project>.")
    revoke.set_defaults(func=_revoke)
    listing = verbs.add_parser("list", help="List Agent Message Grants and Accepts.")
    listing.add_argument("project", nargs="?", help="Filter grants and accepts involving one project.")
    listing.add_argument("--json", dest="as_json", action="store_true", help="Print a JSON array.")
    listing.set_defaults(func=_list)
    policy_parser = verbs.add_parser(
        "policy",
        help="Show or update global allow-all Agent Message policies (local and/or peers).",
    )
    policy_parser.add_argument("--local", choices=("on", "off"), help="Allow all local channels and threads to message each other.")
    policy_parser.add_argument("--peers", choices=("on", "off"), help="Allow cross-machine Agent Messages with all configured Peer Machines.")
    policy_parser.add_argument("--all", choices=("on", "off"), help="Turn both local and peer allow-all policies on or off together.")
    policy_parser.add_argument("--json", dest="as_json", action="store_true", help="Print JSON output.")
    policy_parser.set_defaults(func=_policy)
    log_parser = verbs.add_parser("log", help="Print Agent Message exchange history from the Router ledger.")
    log_parser.add_argument("--project", help="Show only entries where this project is sender or target.")
    log_parser.add_argument("--request", dest="request_id", help="Show one exchange by request ID.")
    log_parser.add_argument("--limit", type=int, default=_DEFAULT_LOG_LIMIT, help="Maximum entries to print (default: 50).")
    log_parser.add_argument("--text", dest="include_text", action="store_true", help="Include message text.")
    log_parser.add_argument("--json", dest="as_json", action="store_true", help="Print a JSON array.")
    log_parser.set_defaults(func=_log)
