"""Transfer a Claude conversation between account homes without copying credentials."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from uuid import uuid4

from ccdmlib.cli._launch import transcript_paths
from ccdmlib.platform import atomic, private_fs

CHUNK_BYTES = 64 * 1024
PENDING_CLEANUPS_DIR = "pending-history-cleanups"


class HistoryMigrationError(RuntimeError):
    """The transcript could not be transferred safely."""


def _validate_thread_id(thread_id: str) -> None:
    if not thread_id or "/" in thread_id or "\\" in thread_id or thread_id in (".", ".."):
        raise HistoryMigrationError(f"Invalid thread id for history transfer: {thread_id!r}")


def _file_digest(path: Path, *, max_bytes: int | None = None) -> tuple[int, str]:
    """Return ``(byte_count, sha256_hex)`` for ``path`` (or its first ``max_bytes``)."""
    digest = hashlib.sha256()
    total = 0
    with path.open("rb") as handle:
        while True:
            if max_bytes is not None:
                remaining = max_bytes - total
                if remaining <= 0:
                    break
                chunk = handle.read(min(CHUNK_BYTES, remaining))
            else:
                chunk = handle.read(CHUNK_BYTES)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return total, digest.hexdigest()


def _copy_verified(source: Path, destination: Path, expected_size: int, expected_sha256: str, label: str) -> None:
    with source.open("rb") as src, destination.open("wb") as dst:
        shutil.copyfileobj(src, dst, CHUNK_BYTES)
        dst.flush()
        os.fsync(dst.fileno())
    try:
        shutil.copystat(source, destination)
    except OSError:
        pass
    if sys.platform != "win32":
        os.chmod(destination, 0o600)
    actual_size, actual_sha256 = _file_digest(destination)
    if actual_size != expected_size or actual_sha256 != expected_sha256:
        raise HistoryMigrationError(
            f"Verification failed after copying {label} to {destination} "
            f"(expected {expected_size} bytes, got {actual_size})"
        )


def _same_path(first: Path, second: Path) -> bool:
    return os.path.normcase(os.path.realpath(first)) == os.path.normcase(os.path.realpath(second))


def _pending_cleanup_path(state_dir: Path, thread_id: str) -> Path:
    _validate_thread_id(thread_id)
    return state_dir / PENDING_CLEANUPS_DIR / f"{thread_id}.json"


def migrate_claude_history(
    *,
    state_dir: Path,
    thread_id: str,
    project_path: str,
    session_id: str,
    source_home: Path,
    target_home: Path,
) -> dict[str, object]:
    """Copy and verify ``session_id`` into ``target_home``, backing up any replaced file.

    The source transcript is kept intact during launch and removed only after
    ``finalize_source_cleanup`` confirms the resumed session is live in
    ``target_home`` and both files pass post-launch verification.
    """
    _validate_thread_id(thread_id)

    source_candidates = [Path(path) for path in transcript_paths(str(source_home), project_path, session_id)]
    source_index, source = next(
        ((index, path) for index, path in enumerate(source_candidates) if path.is_file()),
        (None, None),
    )
    if source is None or source_index is None:
        raise HistoryMigrationError(
            f"The Claude transcript for conversation {session_id} is missing from {source_home} "
            f"(looked for {source_candidates[0]})"
        )

    target_candidates = [Path(path) for path in transcript_paths(str(target_home), project_path, session_id)]
    target = target_candidates[source_index]
    if _same_path(source, target):
        return {
            "source": str(source),
            "target": str(target),
            "target_home": str(target_home),
            "session_id": session_id,
            "backup": None,
            "size": None,
            "sha256": None,
            "same_file": True,
        }

    temporary: Path | None = None
    backup: Path | None = None
    try:
        source_size, source_sha256 = _file_digest(source)
        private_fs.ensure_private_dir(target.parent)
        temporary = target.with_name(f".{target.name}.{uuid4().hex}.tmp")
        _copy_verified(source, temporary, source_size, source_sha256, "Claude transcript")

        if target.exists():
            if not target.is_file():
                raise HistoryMigrationError(f"Destination transcript path is not a regular file: {target}")
            existing_size, existing_sha256 = _file_digest(target)
            backup_dir = state_dir / "account-switch-backups" / thread_id / uuid4().hex
            private_fs.ensure_private_dir(backup_dir)
            backup = backup_dir / target.name
            _copy_verified(target, backup, existing_size, existing_sha256, "destination backup")

        atomic.replace_with_retry(temporary, target)
        temporary = None

        if not target.is_file():
            raise HistoryMigrationError(f"Destination transcript missing after atomic replace: {target}")
        target_size, target_sha256 = _file_digest(target)
        if target_size != source_size or target_sha256 != source_sha256:
            raise HistoryMigrationError(f"Destination transcript failed post-replace verification: {target}")
        if not source.is_file() or _file_digest(source) != (source_size, source_sha256):
            raise HistoryMigrationError(f"Source transcript changed during transfer: {source}")

        return {
            "source": str(source),
            "target": str(target),
            "target_home": str(target_home),
            "session_id": session_id,
            "backup": str(backup) if backup else None,
            "size": source_size,
            "sha256": source_sha256,
            "same_file": False,
        }
    except OSError as error:
        if backup is not None:
            backup.unlink(missing_ok=True)
        raise HistoryMigrationError(f"Could not transfer the Claude transcript: {error}") from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def stage_source_cleanup(state_dir: Path, thread_id: str, migration: dict[str, object]) -> None:
    """Record a verified transfer whose source transcript may be deleted once live."""
    if migration.get("same_file"):
        clear_source_cleanup(state_dir, thread_id)
        return
    marker = _pending_cleanup_path(state_dir, thread_id)
    private_fs.ensure_private_dir(marker.parent)
    payload = {
        "source": migration["source"],
        "target": migration["target"],
        "target_home": migration["target_home"],
        "session_id": migration["session_id"],
        "size": migration["size"],
        "sha256": migration["sha256"],
    }
    temporary = marker.with_name(f".{marker.name}.{uuid4().hex}.tmp")
    try:
        temporary.write_text(json.dumps(payload, sort_keys=True) + "\n", encoding="utf-8")
        if sys.platform != "win32":
            os.chmod(temporary, 0o600)
        atomic.replace_with_retry(temporary, marker)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def clear_source_cleanup(state_dir: Path, thread_id: str) -> None:
    """Drop any pending source-transcript cleanup marker without deleting the source."""
    try:
        marker = _pending_cleanup_path(state_dir, thread_id)
    except HistoryMigrationError:
        return
    marker.unlink(missing_ok=True)


def finalize_source_cleanup(
    state_dir: Path,
    thread_id: str,
    *,
    active_home: str | None,
    active_session_id: str | None,
) -> bool:
    """Remove the original transcript once the resumed session is live and verified.

    Returns ``True`` only when all post-live checks pass and the source file is
    deleted. If the thread changed home/session or either file fails SHA-256
    verification, the source file is preserved and the stale marker is cleared.
    """
    try:
        marker = _pending_cleanup_path(state_dir, thread_id)
    except HistoryMigrationError:
        return False
    if not marker.is_file():
        return False
    try:
        record = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        marker.unlink(missing_ok=True)
        return False

    source_raw = record.get("source")
    target_raw = record.get("target")
    target_home_raw = record.get("target_home")
    session_id = record.get("session_id")
    expected_size = record.get("size")
    expected_sha256 = record.get("sha256")
    if (
        not isinstance(source_raw, str)
        or not isinstance(target_raw, str)
        or not isinstance(target_home_raw, str)
        or not isinstance(session_id, str)
        or type(expected_size) is not int
        or expected_size < 0
        or not isinstance(expected_sha256, str)
    ):
        marker.unlink(missing_ok=True)
        return False

    if (
        not active_home
        or not active_session_id
        or active_session_id != session_id
        or not _same_path(Path(active_home), Path(target_home_raw))
    ):
        marker.unlink(missing_ok=True)
        return False

    source = Path(source_raw)
    target = Path(target_raw)
    if _same_path(source, target):
        marker.unlink(missing_ok=True)
        return False
    if not source.exists():
        marker.unlink(missing_ok=True)
        return False
    if not source.is_file() or not target.is_file():
        marker.unlink(missing_ok=True)
        return False

    # Target may already have new JSONL turns appended by Claude on --resume;
    # verify that its leading transferred bytes still match byte-for-byte.
    if target.stat().st_size < expected_size:
        marker.unlink(missing_ok=True)
        return False
    if _file_digest(target, max_bytes=expected_size) != (expected_size, expected_sha256):
        marker.unlink(missing_ok=True)
        return False
    if _file_digest(source) != (expected_size, expected_sha256):
        marker.unlink(missing_ok=True)
        return False

    source.unlink()
    marker.unlink(missing_ok=True)
    return True
