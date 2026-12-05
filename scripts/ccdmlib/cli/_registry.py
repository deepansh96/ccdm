"""Shared registry-update, registry-read, and Peer Machine label helpers for CLI subcommands."""

from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Callable, Dict

from .list import REGISTRY, _read_registry, fail

_REGISTRY_UPDATE_SCRIPT = Path(__file__).resolve().parents[2] / "registry-update.py"
PEER_LABEL_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")


def is_valid_peer_label(value: Any) -> bool:
    return isinstance(value, str) and bool(PEER_LABEL_RE.fullmatch(value))


class CommandError(Exception):
    """A validation or registry problem reported as `ccdm: …` with exit 1."""


class NoChange(Exception):
    """Sentinel raised inside a locked updater when nothing in registry.json changed."""


def load_registry_update() -> Any:
    test_state = os.environ.get("CCDM_TEST_STATE")
    if not (test_state and os.path.abspath(__file__).startswith(os.path.dirname(test_state))):
        sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("ccdm_registry_update", str(_REGISTRY_UPDATE_SCRIPT))
    if spec is None or spec.loader is None:
        fail(f"could not load {_REGISTRY_UPDATE_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def locked_update(updater: Callable[[Dict[str, Any]], None]) -> bool:
    """Run `updater(registry)` under the shared registry lock; False if `NoChange`."""
    registry_update = load_registry_update()
    try:
        registry_update.update_registry(str(REGISTRY), updater)
    except NoChange:
        return False
    except CommandError as error:
        fail(str(error))
    except FileNotFoundError:
        fail(f"registry.json not found at {REGISTRY}")
    except ValueError as error:
        fail(f"registry.json is invalid JSON: {error}")
    except (TimeoutError, OSError) as error:
        fail(str(error))
    return True


def read_registry_json() -> Any:
    try:
        return json.loads(_read_registry())
    except FileNotFoundError:
        fail(f"registry.json not found at {REGISTRY}")
    except ValueError as error:
        fail(f"registry.json is invalid JSON: {error}")
    except OSError as error:
        fail(str(error))
