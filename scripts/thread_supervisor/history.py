"""Copy a Claude conversation between account homes without copying credentials."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
from uuid import uuid4

from ccdmlib.cli._launch import transcript_paths
from ccdmlib.platform import private_fs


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
    and a transcript already at the target is moved into a private backup
    directory before the new copy replaces it.
    """
    source_candidates = [Path(path) for path in transcript_paths(str(source_home), project_path, session_id)]
    source = next((path for path in source_candidates if path.is_file()), None)
    if source is None:
        raise HistoryMigrationError(
            f"The Claude transcript for conversation {session_id} is missing from {source_home} "
            f"(looked for {source_candidates[0]})"
        )

    target = Path(transcript_paths(str(target_home), project_path, session_id)[0])
    if os.path.realpath(source) == os.path.realpath(target):
        return {"source": str(source), "target": str(target), "backup": None}

    try:
        private_fs.ensure_private_dir(target.parent)
        temporary = target.with_name(f".{target.name}.{uuid4().hex}.tmp")
        shutil.copy2(source, temporary)
        os.chmod(temporary, 0o600)

        backup = None
        if target.exists():
            backup_dir = state_dir / "account-switch-backups" / thread_id / uuid4().hex
            private_fs.ensure_private_dir(backup_dir)
            backup = backup_dir / target.name
            os.replace(target, backup)

        try:
            os.replace(temporary, target)
        except OSError:
            if backup is not None and backup.exists():
                os.replace(backup, target)
            raise
        return {"source": str(source), "target": str(target), "backup": str(backup) if backup else None}
    except OSError as error:
        temporary = locals().get("temporary")
        if isinstance(temporary, Path):
            temporary.unlink(missing_ok=True)
        raise HistoryMigrationError(f"Could not copy the Claude transcript: {error}") from error
