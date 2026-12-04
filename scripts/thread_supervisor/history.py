"""Copy a Claude conversation between account homes without copying credentials."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
from uuid import uuid4

from ccdmlib.cli._launch import transcript_paths
from ccdmlib.platform import atomic, private_fs


class HistoryMigrationError(RuntimeError):
    """The transcript could not be moved safely."""


def migrate_claude_history(
    *,
    state_dir: Path,
    thread_id: str,
    project_path: str,
    session_id: str,
    source_home: Path,
    target_home: Path,
) -> dict[str, str | None]:
    """Copy ``session_id`` into ``target_home`` and keep any replaced file.

    The source transcript is never changed. The copy is published atomically,
    and a transcript already at the target is copied into a private backup
    directory before the new copy replaces it.
    """
    if not thread_id or "/" in thread_id or "\\" in thread_id or thread_id in (".", ".."):
        raise HistoryMigrationError(f"Invalid thread id for backup path: {thread_id!r}")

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
    if os.path.normcase(os.path.realpath(source)) == os.path.normcase(os.path.realpath(target)):
        return {"source": str(source), "target": str(target), "backup": None}

    temporary: Path | None = None
    backup: Path | None = None
    try:
        private_fs.ensure_private_dir(target.parent)
        temporary = target.with_name(f".{target.name}.{uuid4().hex}.tmp")
        shutil.copy2(source, temporary)
        os.chmod(temporary, 0o600)

        if target.exists():
            if not target.is_file():
                raise HistoryMigrationError(f"Destination transcript path is not a regular file: {target}")
            backup_dir = state_dir / "account-switch-backups" / thread_id / uuid4().hex
            private_fs.ensure_private_dir(backup_dir)
            backup = backup_dir / target.name
            shutil.copy2(target, backup)
            os.chmod(backup, 0o600)

        atomic.replace_with_retry(temporary, target)
        temporary = None
        return {"source": str(source), "target": str(target), "backup": str(backup) if backup else None}
    except OSError as error:
        if backup is not None:
            backup.unlink(missing_ok=True)
        raise HistoryMigrationError(f"Could not copy the Claude transcript: {error}") from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
