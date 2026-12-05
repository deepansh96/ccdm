#!/usr/bin/env python3
"""Resolve and validate a Codex Home for a project or root launch."""

from __future__ import annotations

import json
import os
import stat
import sys
from typing import Any

if sys.platform == "win32":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from ccdmlib.platform.paths import expand_home, is_abs


class ResolverError(Exception):
    """An actionable configuration or Codex Home validation failure."""


def selector_value(container: Any, key: str, label: str) -> str | None:
    if not isinstance(container, dict) or key not in container or container[key] is None:
        return None

    value = container[key]
    if not isinstance(value, str):
        raise ResolverError(f"{label} must be a non-empty string; got {type(value).__name__}")
    if not value.strip():
        raise ResolverError(f"{label} must not be empty or whitespace-only")
    return value


def environment_selector(key: str, label: str) -> str | None:
    value = os.environ.get(key)
    if value is None or value == "":
        return None
    if not value.strip():
        raise ResolverError(f"{label} must not be empty or whitespace-only")
    return value


def codex_accounts(registry: dict[str, Any]) -> dict[str, str]:
    accounts = registry.get("codex_accounts")
    if accounts is None:
        return {}
    if not isinstance(accounts, dict):
        raise ResolverError("codex_accounts must be an object mapping Codex Account Aliases to Codex Home paths")

    validated: dict[str, str] = {}
    for alias, home in accounts.items():
        if not isinstance(alias, str) or not alias.strip():
            raise ResolverError("codex_accounts must use non-empty Codex Account Alias names")
        if not isinstance(home, str):
            raise ResolverError(f"codex_accounts['{alias}'] must be a non-empty string Codex Home path")
        if not home.strip():
            raise ResolverError(f"codex_accounts['{alias}'] must not be empty or whitespace-only")
        validated[alias] = home
    return validated


def expand_windows_path(raw_path: str, label: str) -> str:
    try:
        expanded = expand_home(raw_path)
    except RuntimeError as error:
        raise ResolverError(f"{label} path '{raw_path}' cannot resolve '~': {error}")
    if not is_abs(expanded):
        raise ResolverError(f"{label} path '{raw_path}' must be a drive or UNC path, or use '~'")
    return os.path.normpath(expanded)


def expand_path(raw_path: str, label: str) -> str:
    if sys.platform == "win32":
        return expand_windows_path(raw_path, label)

    if raw_path == "~" or raw_path.startswith("~/"):
        home = os.environ.get("HOME")
        if not home or not os.path.isabs(home):
            raise ResolverError(f"{label} path '{raw_path}' cannot resolve '~' without an absolute HOME")
        raw_path = home + raw_path[1:]

    if not os.path.isabs(raw_path):
        raise ResolverError(f"{label} path '{raw_path}' must be absolute or use '~'")

    return os.path.normpath(raw_path)


def validate_account_alias(accounts: dict[str, str], alias: str, label: str) -> None:
    if alias not in accounts:
        raise ResolverError(f"{label} refers to unknown Codex Account Alias '{alias}'")


def resolve_account_home(accounts: dict[str, str], alias: str, label: str) -> str:
    validate_account_alias(accounts, alias, label)
    return validate_home(accounts[alias], f"Codex Account Alias '{alias}'")


def validate_home(raw_path: str, label: str) -> str:
    resolved_path = expand_path(raw_path, label)

    try:
        home_stat = os.stat(resolved_path)
    except FileNotFoundError:
        if os.path.lexists(resolved_path):
            reason = "is a broken symlink"
        else:
            reason = "does not exist"
        raise ResolverError(f"{label} path '{raw_path}' resolves to '{resolved_path}' but {reason}")
    except OSError as error:
        raise ResolverError(
            f"{label} path '{raw_path}' resolves to '{resolved_path}' but cannot be inspected: {error.strerror}"
        )

    if not stat.S_ISDIR(home_stat.st_mode):
        raise ResolverError(f"{label} path '{raw_path}' resolves to '{resolved_path}' but is not a directory")

    for mode, description in (
        (os.R_OK, "readable"),
        (os.W_OK, "writable"),
        (os.X_OK, "traversable"),
    ):
        if not os.access(resolved_path, mode):
            raise ResolverError(f"{label} path '{raw_path}' resolves to '{resolved_path}' but is not {description}")

    config_path = os.path.join(resolved_path, "config.toml")
    if os.path.lexists(config_path):
        try:
            config_stat = os.stat(config_path)
        except OSError as error:
            raise ResolverError(
                f"{label} path '{raw_path}' has an unusable config.toml: {error.strerror}"
            )
        if not stat.S_ISREG(config_stat.st_mode):
            raise ResolverError(f"{label} path '{raw_path}' has a config.toml that is not a regular file")
        for mode, description in ((os.R_OK, "readable"), (os.W_OK, "writable")):
            if not os.access(config_path, mode):
                raise ResolverError(f"{label} path '{raw_path}' has a config.toml that is not {description}")

    return resolved_path


def resolve_codex_home(registry: dict[str, Any], project: str, thread_account: str | None = None) -> str:
    projects = registry.get("projects")
    if not isinstance(projects, dict) or project not in projects:
        raise ResolverError(f"project '{project}' is not present in registry.json")
    project_config = projects[project]
    accounts = codex_accounts(registry)
    # A Thread Conversation's account alias takes the place of the project's
    # codex_account (and so of its codex_home).
    if thread_account is not None:
        return resolve_account_home(accounts, thread_account, f"project '{project}' thread account")

    global_home = selector_value(registry, "codex_home", "top-level codex_home")
    global_account = selector_value(registry, "default_codex_account", "default_codex_account")
    project_home = selector_value(project_config, "codex_home", f"project '{project}' codex_home")
    project_account = selector_value(project_config, "codex_account", f"project '{project}' codex_account")

    if project_account is not None and project_home is not None:
        raise ResolverError(
            f"project '{project}' cannot set both codex_account and codex_home at the same scope"
        )
    if global_account is not None and global_home is not None:
        raise ResolverError("registry cannot set both default_codex_account and top-level codex_home at the same scope")
    if global_account is not None:
        validate_account_alias(accounts, global_account, "default_codex_account")

    if project_account is not None:
        return resolve_account_home(accounts, project_account, f"project '{project}' codex_account")

    if project_home is not None:
        selected_home = project_home
        selected_label = f"project '{project}' codex_home"
    elif global_account is not None:
        return resolve_account_home(accounts, global_account, "default_codex_account")
    elif global_home is not None:
        selected_home = global_home
        selected_label = "top-level codex_home"
    else:
        selected_home = "~/.codex"
        selected_label = "default codex_home"

    return validate_home(selected_home, selected_label)


def resolve_root_codex_home(registry: dict[str, Any], account: str | None = None) -> str:
    root_override = environment_selector("ROOT_CODEX_HOME", "ROOT_CODEX_HOME")
    if root_override is not None:
        return validate_home(root_override, "ROOT_CODEX_HOME")

    accounts = codex_accounts(registry)
    if account is not None:
        if not isinstance(account, str) or not account.strip():
            raise ResolverError("root account must be a non-empty alias")
        return resolve_account_home(accounts, account, "root account")

    root_account = selector_value(registry, "root_codex_account", "root_codex_account")
    if root_account is not None:
        return resolve_account_home(accounts, root_account, "root_codex_account")

    global_home = selector_value(registry, "codex_home", "top-level codex_home")
    global_account = selector_value(registry, "default_codex_account", "default_codex_account")
    if global_account is not None and global_home is not None:
        raise ResolverError("registry cannot set both default_codex_account and top-level codex_home at the same scope")
    if global_account is not None:
        return resolve_account_home(accounts, global_account, "default_codex_account")
    if global_home is not None:
        return validate_home(global_home, "top-level codex_home")

    ambient_home = environment_selector("CODEX_HOME", "ambient CODEX_HOME")
    if ambient_home is not None:
        return validate_home(ambient_home, "ambient CODEX_HOME")

    return validate_home("~/.codex", "default codex_home")


def main(argv: list[str]) -> int:
    account = None
    if len(argv) == 5 and argv[3] == "--account":
        account = argv[4]
    elif len(argv) != 3:
        print(f"Usage: {argv[0]} <registry.json> <project>|--root [--account <alias>]", file=sys.stderr)
        return 2

    try:
        with open(argv[1], encoding="utf-8") as registry_file:
            registry = json.load(registry_file)
        if not isinstance(registry, dict):
            raise ResolverError("registry.json must contain a JSON object")
        if argv[2] == "--root":
            resolved_home = resolve_root_codex_home(registry, account)
        else:
            resolved_home = resolve_codex_home(registry, argv[2], account)
    except ResolverError as error:
        print(f"Codex Home validation failed: {error}", file=sys.stderr)
        return 1

    print(resolved_home)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
