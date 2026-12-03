#!/usr/bin/env python3
"""Resolve the home a project's Gemini (agy) session runs under.

agy keeps its sign-in and data under ``$HOME/.gemini`` (and, with no
Keychain at that home, a token file there), so a second Google account is a
second home folder: ``gemini_accounts`` maps an alias to one, such as
``{"agy-main": "~", "agy-work": "~/.agy-work"}``. A thread's ``--account``
wins, then the project's ``gemini_account``; with neither, agy runs under the
user's own home.

agy on Windows does not take its account from HOME (it reads the user
profile), so there an alias must name the user's own home; any other home is
refused rather than silently running as the account agy is signed in with.

Usage:
  resolve-gemini-home.py <registry.json> <project> [--account <alias>]
  resolve-gemini-home.py <registry.json> --root [--account <alias>]
Prints the absolute home; exits 1 with the reason as the last stderr line.
"""

from __future__ import annotations

import json
import os
import re
import sys
from typing import Any

WIN32 = sys.platform == "win32"
# The home goes into the session's tmux shell command, so only plain paths pass.
# Windows starts the bridge with no shell and allows only the user's own home.
UNSAFE = re.compile(r"[\s'\"$`\\]")


class ResolverError(Exception):
    """An actionable configuration failure."""


def account_home(registry: dict[str, Any], alias: str, label: str) -> str:
    """The home path ``alias`` names; only the entry in use is checked, so a
    bad entry never stops sessions that do not use it."""
    accounts = registry.get("gemini_accounts")
    if accounts is not None and not isinstance(accounts, dict):
        raise ResolverError("gemini_accounts must be an object mapping account aliases to home paths")
    if not accounts or alias not in accounts:
        raise ResolverError(f"{label} '{alias}' is not an alias in gemini_accounts")
    home = accounts[alias]
    if not isinstance(home, str) or not home.strip():
        raise ResolverError(f"gemini_accounts['{alias}'] must be a non-empty home path")
    return home


def expand(path: str) -> str:
    return os.path.normpath(os.path.expanduser(path))


def user_home() -> str:
    return expand("~")


def validate_home(raw: str, label: str) -> str:
    home = expand(raw)
    if WIN32:
        if os.path.normcase(home) != os.path.normcase(user_home()):
            raise ResolverError(f"{label} home '{raw}' is not your own home; agy on Windows does not take "
                                "its account from HOME, so a Gemini account there must name ~")
        return user_home()
    if not os.path.isabs(home) or UNSAFE.search(home):
        raise ResolverError(f"{label} home '{raw}' must be a plain absolute path")
    if not os.path.isdir(home):
        raise ResolverError(f"{label} home '{raw}' is missing; sign in there first with: HOME={home} agy")
    return home


def resolve_gemini_home(registry: dict[str, Any], project: str, account: str | None = None) -> str:
    projects = registry.get("projects")
    entry = projects.get(project) if isinstance(projects, dict) else None
    if not isinstance(entry, dict):
        raise ResolverError(f"project '{project}' is not present in registry.json")
    label = "thread account"
    if account is None:
        account = entry.get("gemini_account")
        label = f"project '{project}' gemini_account"
        if account is not None and (not isinstance(account, str) or not account.strip()):
            raise ResolverError(f"{label} must be a non-empty alias")
    if account is None:
        return user_home()
    return validate_home(account_home(registry, account, label), f"Gemini account '{account}'")


def resolve_root_gemini_home(registry: dict[str, Any], account: str | None = None) -> str:
    root_override = os.environ.get("ROOT_GEMINI_HOME")
    if root_override is not None and root_override != "":
        if not root_override.strip():
            raise ResolverError("ROOT_GEMINI_HOME must not be empty or whitespace-only")
        return validate_home(root_override, "ROOT_GEMINI_HOME")

    label = "root account"
    if account is not None:
        if not isinstance(account, str) or not account.strip():
            raise ResolverError("root account must be a non-empty alias")
    else:
        account = registry.get("root_gemini_account")
        label = "root_gemini_account"
        if account is not None and (not isinstance(account, str) or not account.strip()):
            raise ResolverError(f"{label} must be a non-empty alias")
    if account is None:
        return user_home()
    return validate_home(account_home(registry, account, label), f"Gemini account '{account}'")


def main(argv: list[str]) -> int:
    account = None
    if len(argv) == 5 and argv[3] == "--account":
        account = argv[4]
    elif len(argv) != 3:
        print(f"Usage: {argv[0]} <registry.json> <project>|--root [--account <alias>]", file=sys.stderr)
        return 2
    try:
        with open(argv[1], encoding="utf-8") as source:
            registry = json.load(source)
        if not isinstance(registry, dict):
            raise ResolverError("registry.json must contain a JSON object")
        if argv[2] == "--root":
            print(resolve_root_gemini_home(registry, account))
        else:
            print(resolve_gemini_home(registry, argv[2], account))
        return 0
    except (OSError, ValueError, ResolverError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
