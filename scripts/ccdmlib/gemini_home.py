"""The home a Gemini (agy) session runs under, for the Python launchers.

``scripts/resolve-gemini-home.py`` decides it: a thread's ``--account``, then
the project's ``gemini_account``, each an alias in ``gemini_accounts``; with
neither, the user's own home. agy runs with that home as ``HOME`` (the bridge's
``CCDM_AGY_HOME``) and keeps its conversations in ``<home>/.gemini/antigravity-cli``.
On Windows the resolver allows only the user's own home.
"""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
from types import ModuleType
from typing import Any, Dict, Mapping, Optional, Tuple

_RESOLVER = Path(__file__).resolve().parents[1] / "resolve-gemini-home.py"
DATA_DIR = os.path.join(".gemini", "antigravity-cli")
MAX_AUTO_COMPACT_PCT = 99
MAX_AUTO_COMPACT_TOKENS = (1 << 53) - 1  # JS Number.MAX_SAFE_INTEGER (9007199254740991)


class GeminiHomeError(Exception):
    """The home did not resolve; the message is the reason to show."""


def _resolver() -> ModuleType:
    spec = importlib.util.spec_from_file_location("ccdm_resolve_gemini_home", _RESOLVER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # type: ignore[union-attr]
    return module


def user_home() -> str:
    return _resolver().user_home()


def resolve(registry: Dict[str, Any], project: str, account: Optional[str] = None) -> str:
    """The absolute home agy runs under for a session of ``project``."""
    module = _resolver()
    try:
        return module.resolve_gemini_home(registry, project, account)
    except module.ResolverError as error:
        raise GeminiHomeError(str(error)) from None


def resolve_root(registry: Dict[str, Any], account: Optional[str] = None) -> str:
    """The absolute home agy runs under for root Gemini."""
    module = _resolver()
    try:
        return module.resolve_root_gemini_home(registry, account)
    except module.ResolverError as error:
        raise GeminiHomeError(str(error)) from None


def data_dir(home: str) -> str:
    """agy's data directory under ``home``."""
    return os.path.join(home, DATA_DIR)


def parse_non_negative_int(
    registry: Mapping[str, Any],
    entry: Mapping[str, Any],
    project: str,
    key: str,
    max_value: int,
) -> Optional[int]:
    """Parse an optional non-bool integer from ``entry`` (overriding ``registry``) in ``0..max_value``."""
    if key in entry and entry[key] is not None:
        raw = entry[key]
        scope = f"project '{project}'"
    elif key in registry and registry[key] is not None:
        raw = registry[key]
        scope = "registry"
    else:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0 or raw > max_value:
        raise ValueError(f"Invalid {key} '{raw}' for {scope} (expected an integer from 0 to {max_value})")
    return raw


def parse_auto_compact_settings(
    registry: Mapping[str, Any],
    entry: Mapping[str, Any],
    project: str,
) -> Tuple[Optional[int], Optional[int]]:
    """Return ``(auto_compact_pct, auto_compact_tokens)`` from ``entry`` or top-level ``registry``."""
    pct = parse_non_negative_int(registry, entry, project, "gemini_auto_compact_pct", MAX_AUTO_COMPACT_PCT)
    tokens = parse_non_negative_int(registry, entry, project, "gemini_auto_compact_tokens", MAX_AUTO_COMPACT_TOKENS)
    return pct, tokens
