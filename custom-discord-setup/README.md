# Custom Discord Setup (Optional)

> [!WARNING]
> BetterDiscord and Discord client modifications violate Discord's Terms of Service; account action is possible. This folder is an optional, unofficial desktop setup, completely independent of CCDM itself, and is not affiliated with or endorsed by Discord, BetterDiscord, or the theme author. Use at your own risk.

An optional BetterDiscord setup tailored for CCDM: a rebuilt self-contained Frosted Glass theme and eight plugins.

| Piece | File | What it does |
|---|---|---|
| Theme | `theme/FrostedGlass.theme.css` | Self-contained Frosted Glass v3 rebuilt for current Discord: blurred wallpaper, per-region darkness, window padding/roundness, frosted overlays, rename-safe selectors |
| Usage panel | `UsagePanel.plugin.js` | AI usage limits (Claude, Codex, Antigravity) from CCDM's usage history, plus cached Usage Report extras (plans, available resets, extra usage, API/balance accounts) |
| Health panel | `health/HealthPanel.plugin.js` | CPU, memory, GPU, heat, disk, battery, network, top apps for this Mac |
| Controls panel | `controls/ControlsPanel.plugin.js` | Discord controls. Sound: mute all Discord audio, volume slider. Themes: switch BetterDiscord themes on and off. Look: curated controls for Frosted Glass (accent gradient, link colour, background blur, chat and sidebar darkness, window padding and roundness, background picture) and automatic CSS-variable controls for other themes |
| Channel panes | `panes/ChannelPanes.plugin.js` | Extra channels/threads as side-by-side chat columns; hide/show the left sidebar |
| Pinned channels | `pins/PinnedChannels.plugin.js` | Channels, threads and DMs pinned as small circles in the main chat's top bar; click one to open it. Short names, colours, collapsible groups |
| Prompt pad | `pad/PromptPad.plugin.js` | A calm, minimal editor for writing long prompts, opened from a pencil button in the title bar; saved as you type, a few pages, Copy or Send to message box |
| Agents panel | `agents/AgentsPanel.plugin.js` | Floating "Agents" inbox (Problems, New reply, Working, Your turn (seen), Older) with unread/seen split, per-thread notes, filter, hide and one-click jump, toggleable status dots across sidebar rows, pinned chips and pane headers (plus hover card and optional clickable finished-turn alert toasts), a channel-header bar with a floating "Where was I" thread-memory/links/media card, and a collapsible main-chat command bar with a `/` CCDM command builder from CCDM's local thread state |
| Reply reader | `reader/ReplyReader.plugin.js` | Main-chat reply reader for CCDM conversations: wrapping question & options bar directly above the command bar (0 px when idle; inserts the letter into an empty box, never sends), optional text-estimated folding of long older agent replies with "Show all (N lines)", and optional spacing tightening for consecutive agent split parts within 15 s. Independent of `state.json`; makes no network or file reads |

Minimised, the panels are round icons in one row in the server header, left to right Agents, Controls, Health, Usage (left of the Invite button). With the sidebar hidden they sit in the title bar from x 180.

Each of the four panels (Usage, Health, Controls, Agents) also has an **attached** mode: click its header dock button (or drag a floating panel to the window's right edge) to place it in a resizable dock on the right side of Discord while shrinking Discord's content so nothing is covered. Up to **two columns** can sit side by side (e.g. Agents beside Usage), each with its own left-edge resize handle and saved width; click the split/stack button in a docked panel's header (or drag a floating panel to the left edge of the dock) to move a panel into its own side column or stack it as a bottom tab. Within any column, one panel stays open at the top filling the height (scrolling inside itself) while other panels in that column collapse to compact tabs at the bottom — click a tab header (or press Enter/Space on it) to swap it to the top, use a tab's header buttons to float or minimise it, or drag any header left out of its column to float it again. On narrow windows (< 1,012 px) two columns temporarily merge into one tabbed column and restore when widened.

## Install on a Mac

Requires macOS with Xcode Command Line Tools (`/usr/bin/python3`; install with `xcode-select --install` if missing).

1. Install BetterDiscord from https://betterdiscord.app and open Discord once.
2. Quit Discord (so the script can enable the theme on a fresh install and register new plugins), then:

```bash
cd custom-discord-setup
./install.sh
```

3. Start Discord.

`./install.sh --no-jobs` skips the background jobs; `./install.sh --dry-run` copies files, renders plists, and registers missing plugins without calling `launchctl` or deleting legacy plists. Re-run `./install.sh` after a `git pull` to update. Existing theme and plugin switches are never changed (new plugins arrive switched off; an existing `themes.json` is never touched). To retire LaunchAgents installed under an older prefix during migration, set `BD_LEGACY_LABEL_PREFIX=<old.prefix>` when running `./install.sh`.

### What the script changes

- Copies the theme to `~/Library/Application Support/BetterDiscord/themes/`, the plugins to `.../plugins/`, the usage/health collector scripts to `.../usage-panel/`, and `agents/ccdm_state.py` to `.../agents-panel/`.
- Installs three LaunchAgents in `~/Library/LaunchAgents/`:
  - `com.ccdm.bd-health-panel` runs `health-export.py` every 15 s and writes `health.json`.
  - `com.ccdm.bd-usage-panel` runs `export.py` every 2 min (and when the panel's refresh button is pressed) and writes `usage.json`. It reads `~/Library/Application Support/CCDM/usage-stats/history.sqlite3` and, when CCDM's `scripts/usage-stats-poster.py` is present (wired automatically via `BD_USAGE_POSTER`, or overrideable with that environment variable), caches its `--dry-run` output in `usage-report.json` at most once every 10 min (silent no-op if absent). Without CCDM on the machine this job is skipped and the Usage panel shows no data.
  - `com.ccdm.bd-agents-panel` runs `ccdm_state.py` every 10 s (background priority, nice 10) and writes `agents-panel/state.json` read-only from `~/.local/state/ccdm/`. Without CCDM's state folder this job is skipped.

### Remove

Remove all background jobs:

```bash
for l in com.ccdm.bd-usage-panel com.ccdm.bd-health-panel com.ccdm.bd-agents-panel; do
  launchctl bootout gui/$(id -u)/$l; rm -f ~/Library/LaunchAgents/$l.plist
done
```

Then delete the theme and plugin files from the BetterDiscord folder (or switch them off in Discord's settings).

Remove only the Agents panel and Reply reader (including the exporter folder and saved notes/settings):

```bash
launchctl bootout gui/$(id -u)/com.ccdm.bd-agents-panel 2>/dev/null || true
rm -f ~/Library/LaunchAgents/com.ccdm.bd-agents-panel.plist
rm -rf "$HOME/Library/Application Support/BetterDiscord/agents-panel"
rm -f "$HOME/Library/Application Support/BetterDiscord/plugins/AgentsPanel.plugin.js" \
      "$HOME/Library/Application Support/BetterDiscord/plugins/ReplyReader.plugin.js" \
      "$HOME/Library/Application Support/BetterDiscord/plugins/AgentsPanel.config.json" \
      "$HOME/Library/Application Support/BetterDiscord/plugins/ReplyReader.config.json"
```

## Windows

The theme, `panes/ChannelPanes.plugin.js` and `controls/ControlsPanel.plugin.js` work as they are: copy them into `%AppData%\BetterDiscord\themes` and `\plugins` and enable them in Discord's settings. The Usage panel's numbers need CCDM's usage export, and the Health panel's collector (`health/health-export.py`) is macOS-only.

## Using it

- **Themes (Controls panel):** every installed BetterDiscord theme with an on/off switch (author and version underneath). It follows changes made in BetterDiscord's own settings within a second. The Look section follows whichever theme is enabled—showing hand-picked controls for Frosted Glass, or auto-detected CSS variable controls for other installed themes—with per-theme saving and reset.
- **Look (Controls panel):** live controls for Frosted Glass: primary and secondary accent gradient colours, link colour, background blur (0-20 px), chat darkness (0-100 %), sidebar darkness (0-100 %), window padding (0-40 px), window roundness (0-24 px), and a custom background picture URL (leave empty for the theme's default). Changes preview live as you drag and are saved per theme; *Reset look* clears overrides and returns the theme to its own defaults. Other installed themes get automatic colour and numeric controls from their `:root` CSS variables (up to 12).
- **Mute all Discord audio:** right-click the speaker circle (Controls), or press M while it has focus; or click it and use the Mute button. The circle turns red with a crossed-out speaker while muted. The hover card shows the state and volume.
- **Volume:** slider in the Controls panel, 0-100 %, for calls, pings, videos and other Discord sounds. 100 % is Discord's normal output volume (Discord's own scale goes to 200; a boost set in Discord's voice settings shows as 100 % and is kept until you move the slider). Unmuting restores the slider's level; moving the slider while muted only changes that level.
- **Panes:** right-click a channel or thread → *Open in pane*, or Alt+click it. Cmd+Shift+W closes the focused pane. Up to 3.
- **Sidebar:** button in the title bar, or Cmd+\.
- **Prompt pad:** the pencil next to the sidebar button, or Cmd+Shift+O. Just the text until you move the mouse; then the pages (*+* for a new one, hover a page's name for ×, with Undo), the word count, text size, *Clear page*, *Copy* (Cmd+Shift+C) and *Send to message box* (Cmd+Enter), which fills the open channel's box for you to review and send. Esc or a click outside closes it; the text is kept (saved as you type) and the caret is where you left it.
- **Agents panel (`v1.5.3`):** round icon with an attention-count badge = New reply + recent Problems (excludes seen "your turn" threads, older threads, failed threads > 3 days old, threads stopped by the operator, working threads, and project channels; hidden at 0). Hides automatically while Discord's User Settings layer or a modal/image viewer is open. Opens five collapsible groups in order — **Problems** (stuck > 6 h, unanswered, recent non-operator failed), **New reply** (unread recent turns, bold), **Working**, **Your turn (seen)** (collapsed, dim), and **Older** (collapsed, > 3 days, operator-stopped, paused or no messages yet) — with a filter box, per-row **Hide** (hidden until status or turn changes), one-line per-thread notes under thread names, and one-click jump (resolves archived threads through `parent_channel_id` and uses the bare-export router fallback). Project channels are left out of the panel lists; when open, their header bar shows only context % (if `context.json` exists). On threads, the header bar shows an inline provider logo (`claude`, `gemini`, `codex`, or a fallback glyph) paired with model/effort/account (dropping the redundant provider prefix while keeping the full provider label in the tooltip and `aria-label`, falling back to `[logo] <provider>` when no model/effort/account is set, and wrapping onto a second header row when space is tight instead of clipping or hiding), a context % bar (amber at 70 %, red at 85 %, coexisting with Pinned channels), and a **Where was I** button; on narrow headers it compacts in order: **Where was I** becomes a small icon, context becomes `NN%` only, and the provider logo + model/effort/account stays visible. Clicking the context bar inserts text into an empty message box without sending: `/compact` when not working, or `queue compact using tmux send keys` while working *(uses a tmux-queue phrase during active turns because live sessions cannot run `/compact` mid-turn)*; if the box already has any text (even whitespace), it leaves the draft and clipboard untouched and shows a warning toast.
  - *First-install defaults (switch any of them in the Agents panel footer):*
    - **Header bar:** ON — click **Header bar** in the panel footer to hide/show it.
    - **Count badge:** ON — click **Count badge** in the panel footer to hide/show the number on the dock button.
    - **Status dots:** ON — click **Status dots** in the panel footer to turn sidebar/pin/pane dots off or on.
    - **Alerts:** OFF — click **Alerts** in the panel footer to turn clickable finished-turn toasts on.
    - **Command bar:** ON, collapsed to its small `⋯` button — click `⋯` above the message box to expand/collapse the chip row, or click **Command bar** in the panel footer to remove it completely.
  - *Unified colour legend (same meaning on the dock orb, badge, panel chips/headings/dots, sidebar/pin/pane dots, hover cards and alert toasts):*
    - **Red** (rounded square with white bar on dots) — **Problem**: stuck, message not picked up / queued, or recent failure.
    - **Green** (solid circle = unread new reply; hollow ring = your turn (seen)) — **Your turn / New reply**.
    - **Blue** (pulsing circle on dots, plus elapsed minutes like `12m` in the sidebar) — **Working**.
    - **Amber** (hollow square on dots) — **Paused** (and warnings / 70–84 % context).
    - **Grey** (hollow ring on dots) — **Idle / No messages yet / Stopped / Quiet / Stale**.
  - *Status dots everywhere:* static base rules (`<style id="ccdm-dots-base">`) plus tiny custom-property overrides (`<style id="ccdm-dots">`, zero DOM observers) draw the legend above on sidebar thread rows, parent channels (only when their thread rows are collapsed/not visible), pinned-channel chips (`data-pc-id`), and side-pane titles (`data-cp-id`). Hovering any CCDM row in the sidebar opens a small card with status, waited time, model and context % (or child thread summary on a parent channel). A once-a-minute self-check warns in the panel footer if Discord's channel-list selector stops matching (and if Discord's unread store is unavailable, recent replies are shown as new with a footer note).
  - *Finished-turn alerts (default OFF):* when switched on, a working agent finishing (or failing, excluding operator-stopped threads) in a thread not open in main chat or any ChannelPanes side pane shows a clickable toast at top-right (clear of the typing area and offset below the "Where was I" card header when open) that jumps straight to that thread (bursts collapse into one summary toast; turns that finish while Discord is hidden queue into one `"While you were away"` summary when you return).
  - *Command bar & `/` CCDM builder (main chat only; default ON, collapsed to `⋯`):* a collapsible chip row right above the main chat's bottom composer (never inside inline message edits or side panes; remembers collapsed state; fixed 30 px height; no z-index over autocomplete lists; never covers Discord's reply bar, attachment tray or typing indicator). Phrase chips append at the end of any draft (adding a space if needed) without stealing focus and **never send**; slash chips (`/pause`, `/unpause`, `show model` → `/model`, and smart `compact`) refuse if the box already has a draft. Includes 13 default chips (`update?`, `next?`, `tldr?`, `explain in simple words`, `git status`, `anything uncommitted?`, `local cleanup?`, `pr links?`, `get it reviewed by opus sub agents`, smart `compact`, `/pause`, `/unpause`, `show model`), `+` to turn the current box text into a chip, and right-click to edit, move, delete, sort by click count, or reset defaults. On CCDM channels/threads, `/` (or `Cmd+Shift+;`) opens the CCDM command builder (draft preserved per channel across outside clicks and channel switches until insert succeeds) with four forms — **Change thread** (`/config`, prefilled from the open thread with a warning when changing provider or account), **New thread** (`/thread <name> --provider … --account … --model … --effort … [multi-line first message]`), **Restart · Start over** (`/restart`, `/clear`), and **Close** (`/close`, in red) — all inserting for review and refusing if the box isn't empty. Exposes `window.__ccdmAgentState` (including `choices`) for peer plugins.
  - *"Where was I" card (per-thread memory, links & media shelf):* opened from the **Where was I** button on the thread header bar (no global shortcut bound; `Esc` hides it only when focus is inside the card or nothing is focused so Discord's own `Esc` actions still work; follows channel switches; sits below Discord's header pop-ups and hides under User Settings/modals; avoids overlapping the expanded Agents panel and ChannelPanes side panes). Computed purely on demand while open from Discord's `MessageStore` (throttled to 500 ms for the open channel, zero work while closed or hidden, never sends, and writes **nothing** to disk except your own per-thread notes in `BdApi.Data("AgentsPanel", "notes")`):
    - **Goal / Earliest loaded message** (first 2 lines of the first loaded message; labelled **Earliest loaded message** with a hint to press **Load older** whenever earlier messages exist), **My note** (1-line editable note up to 200 characters saved on blur or after 400 ms and also shown under the thread name in the Agents panel), **Last I asked** (last 2 owner messages by `UserStore.getCurrentUser().id` + **Show message**), **Last answer** (first 3 lines of the last webhook/agent reply + **Show message**), and clearly labelled **Guest** messages (`Guest · <name>`).
    - **Links shelf:** extracts links from message text (including code blocks), embeds, and non-media file attachments, deduplicated newest-first into **PRs & issues**, **Pages & artifacts**, **Files & builds**, and **Other**, with bidi-stripped last-path-part + host labels, message time, **Copy**, plain external link open (`target="_blank" rel="noopener noreferrer"`, with `discord.com/channels/...` links opening in-app), **Show message**, live search filter, and a 200-item cap with **Show more**.
    - **Media shelf:** lazy-loaded (`loading="lazy"`) `https:` image and video thumbnails using Discord's `media.discordapp.net` still-frame parameters (`?format=webp&width=160&height=120`) or a plain play tile for non-proxy videos (never loading full video files into `<img>`), reusing tiles by URL so live edits never flicker, capped at 60 with **Show more**; clicking any tile shows that message (no custom viewer).
    - **Load older (up to 500):** strictly user-triggered button that snapshots **Last I asked** / **Last answer** before fetching earlier pages via Discord's `fetchMessages`, caches links and media from fetched pages in card memory only, shows a plain notice if chat is no longer at the newest messages, and stops at **500 loaded (most)** or **All loaded**.
- **Reply reader (`v1.1.1`, main chat only; side panes untouched):** works on CCDM conversations using `window.__ccdmAgentState` when `AgentsPanel` is running (re-subscribes automatically if `AgentsPanel` restarts), or falls back to channels with webhook messages whose author name matches `<name>-(claude|codex|gemini)` (with optional ` · NN%`). Only messages with both a webhook id and that agent name pattern count as agent messages (other webhooks and guest humans are ignored). Independent of `state.json`, reads no files, makes no network requests, and pauses all work while Discord is hidden.
  - *First-install defaults (change any of them in **Settings → Plugins → ReplyReader**):*
    - **Question bar above the message box:** ON — toggle **Question bar above the message box** in ReplyReader's plugin settings.
    - **Fold long agent messages:** OFF — turn on **Fold long agent messages** in ReplyReader's plugin settings once you want older long replies folded.
    - **Join split agent replies:** OFF — turn on **Join split agent replies** in ReplyReader's plugin settings if you want tighter vertical spacing between consecutive agent messages (Discord already groups consecutive webhook headers).
  - *Question bar above the message box:* takes **0 px when idle** and keeps the chat pinned to the bottom when a question appears (skips inline message-edit forms). Scans agent messages after the later of your last typed message or the last agent message you reacted to (any reaction counts as an answer, so a follow-up question after a reaction still appears); hides automatically while viewing an older history window (`hasMoreAfter`). Detects `A`–`F` / `🇦`–`🇫` options (even with multi-line explanations underneath, and always preferred over any trailing numbered steps), `1`–`4` numbered options only when no lettered options exist and a `?` line sits within 2 lines, and questions ending in `?` (including mid-line `?` sentences in the last 6 non-empty lines, ignoring code and URLs). Shows the question (up to 2 lines), **Show message** (scrolls or falls back to Discord's jump-to-message), **×** (hide for this turn), and wrapping option buttons (`max-width: calc(50% - 4px)`, full text on hover). Clicking an option **inserts the letter into an empty main-chat box and never sends or reacts**; if the box has text, it does nothing and shows `Box has text: clear it to insert X`.
  - *Fold long agent messages (default OFF):* estimates rendered line count from message text and chat width (no DOM height measuring, no scroll listener) so styles apply before messages scroll into view without layout jumps. Folds eligible agent replies (including joined split replies folded as one unit, never fading in the middle) longer than **30 lines** (**Fold agent messages longer than (lines)**) to **12 lines** (**Lines to keep visible when folded**) with a fade and a **Show all (N lines)** button that expands the whole reply for the session. Never folds the newest agent reply, never folds the current search/jump target (`jumpTargetId`), never folds a message already on screen when the decision first applies, and requires at least 2 minutes before your next message. **Only fold messages from before my last reply (recommended)** is **on by default** when folding is enabled.
  - *Join split agent replies (default OFF):* tightens vertical spacing between consecutive agent messages from the same author within **15 seconds** (applied only to the newest 60 messages using lightweight ID-based CSS selectors).
- **Pinned channels:** right-click a channel, thread or DM → *Pin to top bar*. The circles sit in the main chat's top bar, between the title and the toolbar icons: click to open, drag sideways (or Alt+Left/Right) to reorder, right-click → *Unpin*. A dot means unread, a red number means mentions. When they do not all fit, a *+N* circle lists the rest.
  - *Rename…* (right-click a pin) gives it a short name of up to 5 letters (3 or more make it a pill); leave it empty to go back to the automatic initials.
  - *Group ▸ New group…* puts pins in a named, coloured group: each group sits in its own capsule, led by its name (ungrouped pins come first). Click the name to collapse or expand the group; right-click it to rename, recolour, collapse or *Ungroup*. *Group ▸ <name>* / *Remove from group* move a pin.
  - Drag a pin next to another (in any group) or onto a group's chip to move it there; drag a chip to reorder whole groups. An ungrouped pin can have its own *Colour…*.

## First five minutes

Ten quick checks after turning **AgentsPanel** (and then **ReplyReader**) on in real Discord:

1. The Agents round icon appears in the server header row, left of Controls.
2. Open the panel: your waiting threads are listed and the badge number makes sense.
3. Thread rows in the sidebar have coloured dots, one per row, and no dots on unrelated channels.
4. Open a thread: the header bar shows provider/model/effort/account, context % and **Where was I**, and the pinned chips still fit.
5. Click **Where was I**: your last two messages and the agent's last reply are right. Type a note, switch threads and back, and the note is still there.
6. In the card, open one link (it opens in your browser), press **Copy** on another, and click a picture tile (the chat scrolls to it).
7. Press **Load older** once: the chat still shows the newest message and **Last answer** doesn't change.
8. With the card open, open the Pins or Threads pop-up from the header, and press `Esc` while replying to a message — the card stays behind Discord's pop-up and does not intercept `Esc`.
9. Open User Settings and an image: the panel and card hide, then come back.
10. Type a little in a busy thread and hover over messages: no lag compared with the plugin switched off.

## Working on it

- The installed theme is usually edited in place. `scripts/pull-live.sh` copies the installed files back into the repo.
- Test pages (plain browser, fake data): `harness/` for the Usage panel, `health/harness/` for the Health panel and `controls/harness/` for the Controls panel (mute and volume, the Themes switches (`--video-themes` records a demo), the Look controls for Frosted Glass and generic fallback themes, the mute take-over from UsagePanel 1.8, the three-circle row; `--video` records a Look demo, `--video-sound` a Sound one), `panes/harness/` for Channel panes headless regression checks (on a stand-in Discord layout and stores), `pins/harness/` for Pinned channels (on a fake Discord header), `pad/harness/` for the Prompt pad (`--video` records a demo), `agents/harness/` for the Agents panel, header bar, status dots, finished-turn alerts, command bar and "Where was I" card (`--video` records a demo; `agents/test_ccdm_state.py` tests the exporter), `reader/harness/` for the Reply reader (`--video` records a demo). They run with Playwright: `PW=<path to playwright-core> CHROME=<chromium binary> SHOT_DIR=<dir> SHOT_PREFIX=x node run.js`.
- ChannelPanes's live Discord integration relies on Discord's internals (beyond the stand-in checks in `panes/harness/`) and needs a running Discord to verify end to end. A Discord update can break it; the main chat keeps working.

## Attribution & Notes

- `theme/FrostedGlass.theme.css` is a self-contained rebuild of [DiscordStyles/FrostedGlass](https://github.com/DiscordStyles/FrostedGlass) by **Gibbu#1211** (MIT License) updated for current Discord DOM classes, keeping its upstream default background image URL (`https://i.imgur.com/kYW2H5C.jpg`).
- BetterDiscord and Discord client modifications violate Discord's Terms of Service; account action is possible. This setup is not affiliated with or endorsed by Discord, BetterDiscord, or the theme author.
