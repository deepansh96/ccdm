---
name: setup-openrouter-codex
description: Configure and test an isolated OpenRouter Codex home without changing other accounts.
triggers:
  - "OpenRouter"
  - "DeepSeek Flash Latest"
edges:
  - target: context/session-management.md
    condition: when selecting the home on a registered project
  - target: context/discord-security.md
    condition: when handling credentials or testing Discord integration
last_updated: 2026-12-05
---

# Set Up OpenRouter For Codex

## Context
OpenRouter exposes an OpenAI-compatible Responses endpoint. Codex uses the
`responses` wire API and reads the OpenRouter key from the home's private
`api-key` file through a command-backed provider auth entry.

## Steps
1. Confirm the model slug in OpenRouter's model catalog. The rolling DeepSeek
   Flash alias is `~deepseek/deepseek-flash-latest`.
2. Run the helper. Supply the key through the hidden prompt, environment, or
   stdin. Existing homes and checkout paths are refused.
   - macOS: `python3 scripts/setup-codex-openrouter.py --home <external-home>`.
   - Windows: `python scripts/setup-codex-openrouter.py --home <external-home>`. Windows has no `/bin/cat`, so the helper writes `node` as the auth command, with the `api-key` path as its last argument. Node must be on `PATH` for a session that uses the home.
   - **After** the helper creates the home (it refuses pre-existing homes), link the user's machine-wide global `AGENTS.md` (not this repo's `AGENTS.md`; see `.mex/context/session-management.md`) to `<external-home>/AGENTS.md` before running step 3.
3. Test with the isolated home before assigning it to a project:

   ```bash
   CODEX_HOME=<external-home> codex exec --skip-git-repo-check --ephemeral \
     -C /tmp 'Reply with exactly: OK'
   ```

4. Add the home as an alias in the ignored `registry.json` `codex_accounts`
   object through a locked registry update. Preserve every other alias and the
   current `default_codex_account`.
5. Validate the current root/default selection and the alias with
   `scripts/resolve-codex-home.py`.
6. Assign the alias to a project only when requested. Restart only that
   project's session with `scripts/ccdm stop-session <project>` and
   `scripts/ccdm start-codex-session <project>`.
7. Replace the key with `--rotate-key`, then restart only sessions using the
   home.

## Gotchas
- OpenRouter model IDs can begin with `~`; keep the exact slug.
- Use `https://openrouter.ai/api/v1`, `wire_api = "responses"`, and
  `supports_websockets = false`.
- Keep the key in the private `api-key` file. Do not put it in the TOML,
  environment variable for a running session, or command arguments.
- Do not change the default Codex account or assign projects unless the owner
  asks.
- The usage poster reports the home in the `Others` section from its
  `ccdm-openrouter.json` marker (`{"version": 1, "provider": "openrouter", ...}`)
  and private `api-key`, fetching account-wide credits (`/api/v1/credits`) and
  best-effort key spend (`/api/v1/key`) from `https://openrouter.ai` without
  spawning Codex app-server; OpenRouter usage is separate from OpenAI/ChatGPT
  Codex quota windows.

## Verify
- [ ] `<external-home>/AGENTS.md` is linked to the user's machine-wide global `AGENTS.md`.
- [ ] No credential contents were printed or copied.
- [ ] The generated home and files are private:
  - macOS: `0700`/`0600`.
  - Windows: the home's access list names only the current user (and SYSTEM) and inherits nothing; `--rotate-key` repairs it before writing the key.
- [ ] One live Codex call through the new home succeeds.
- [ ] The configured model is the intended rolling or concrete OpenRouter slug.
- [ ] Existing defaults, other aliases, projects, and running sessions are
      unchanged.
- [ ] Update relevant scaffold state and run `npx mex-agent check` after scaffold edits.

## Debug
- `401` or authentication failure: rotate the key rather than editing the TOML.
- Unknown model: check the current OpenRouter model catalog and re-create the
  home with the correct `--model`.
- Wrong account selected: confirm the project has no same-scope `codex_home`
  override and restart the session after changing `codex_account`.

## Update Scaffold
- [ ] Update `.mex/ROUTER.md` Current Project State if the reusable workflow
      changed.
- [ ] Update the setup context and README when commands or guarantees change.
