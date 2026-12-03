/**
 * @name PinnedChannels
 * @author CCDM
 * @version 1.3.1
 * @description Pin channels, threads and DMs as small bubbles in the main chat's top bar; click one to open it there. Short names, colours and collapsible groups shown as capsules. Right-click a channel, thread or DM → Pin to top bar.
 */

// ===== Discord's DOM: the only place that knows the main chat header's class names ======================
// Class names carry hashed suffixes, so match by prefix. Probed in Discord's DOM:
//   div.subtitleContainer_z_gUBg > section.title_z_gUBg.container_ybUK7Z[aria-label="Channel header"] (x374 y33 h49,
//   position relative, z-index 100) > div.upperContainer_ybUK7Z (y41 h32) > [div.children_ybUK7Z (flex 1 1 0, overflow
//   hidden: channel icon, h2 parent name, caret, h2 thread name, hiddenVisually spans), div.toolbar_ybUK7Z (32 px icon
//   buttons, then div.search_ 244x28)]. The bubbles go in the empty stretch between the title and the toolbar.
const DOM = {
    // Candidates for the header bar. The leftmost visible one with a toolbar inside is the main chat's
    // (Discord's own thread split view and ChannelPanes' panes sit to its right; `exclude` drops them anyway).
    header: ['section[class*="title_"]', 'div[class*="upperContainer_"]'],
    // The toolbar inside the header. Everything in the header that is not the toolbar counts as the title side:
    // its rightmost visible glyph or icon is the left limit, so a stretched title container does not matter.
    toolbar: ['[class*="toolbar_"]'],
    // Headers inside these are never the main chat's.
    exclude: '.cp-root, .pc-root, [class*="threadSidebar_"], [class*="chatLayerWrapper_"]',
    // Discord's app layers (base app vs. user settings); a hidden layer hides the bubbles.
    layer: '[class*="layer_"]',
    // Only used by probe(): the main chat column, to report its container chain.
    mainChat: 'main[class*="chatContent"]',
    // Only used by stack(): Discord's popout layers (z-index 1002), which must stay above the row.
    popoutLayer: '[class*="layerContainer"]',
};
// =========================================================================================================

const VERSION = "1.3.1";       // keep in step with @version above
const DEBUG = false;           // test hook: runs named read-only actions from $BD_PINS_DEBUG_DIR/cmd.json (live probing). Ship false.
const DEBUG_DIR = (typeof process !== "undefined" && process.env && process.env.BD_PINS_DEBUG_DIR) || "";
// The row is 28 px tall inside the toolbar's 32 px band. Ungrouped pins (and "+N") are standalone glass pills of the row's
// height; a group is one capsule of the same height whose pins are flat 22 px segments (no outline of their own).
const SIZE = 26;               // ungrouped pin height and circle diameter (standalone pills sit 1 px inside the row)
const SEG_H = 22;              // a pin inside a capsule
const GAP = 6;                 // between ungrouped pins (and before "+N")
const CAP_H = 28;              // capsule height = row height
const CAP_GAP = 10;            // between capsules, and between the ungrouped pins and the first capsule (5× the inside gap)
const CAP_PAD_L = 5;           // capsule's left edge to its label (the label has its own 6 px inner padding)
const CAP_PAD_R = 3;           // last segment to the capsule's right edge (3 px all round a 22 px segment)
const CAP_PAD_R_LABEL = 4;     // right padding of a collapsed capsule (label, count, chevron)
const CAP_INNER = 2;           // between segments inside a capsule
const CHIP_GAP = 2;            // label (with its chevron) to the first segment
const CARD_DELAY = 280;        // hover card shows after this long (at once when moving between items)
const EDGE_GAP = 12;           // kept clear next to the title and the toolbar
const ALIGN = "right";         // "right": the row hugs the toolbar, so bubbles do not jump when the title length changes
const POLL_MS = 500;           // re-check the header this often (Discord swaps it without events)
const FULL_SEARCH_EVERY = 8;   // polls between full header searches while the cached header is still on the page
const RESTORE_TRIES = 40;      // polls (~20 s) a pinned channel may be missing before it shows as unavailable
const OPEN_CHECK_MS = 1600;    // after a click, how long before checking the channel really opened
const STATES_MIN_MS = 100;     // store events (ReadStateStore fires constantly) repaint the marks at most this often
const FULL_LAYOUT_EVERY = 10;  // polls between full re-measures when nothing about the header moved (safety net, ~5 s)
const DRAG_START = 4;          // px of movement before a press becomes a drag
const CARD_GAP = 8;
const MARGIN = 8;              // keep popups this far inside the window
const SHORT_MAX = 5;           // characters in a pin's short name (more than 2 makes the bubble a pill)
const GROUP_MAX = 8;           // characters in a group name
// Discord's header section is z-index 100 in the root stacking context, popout layers 1002, the title bar 999999,
// the Usage/Health/Controls circles 2147483000: the row must be above 100 to take clicks, and stays below the rest.
const Z = 120;
// text, DM, group DM, news, threads, forum, media. Not voice (2) or stage (13): opening one must never join a call by surprise.
const PINNABLE = new Set([0, 1, 3, 5, 10, 11, 12, 15, 16]);
const THREAD_TYPES = new Set([10, 11, 12]);
const MENU_ITEM_ID = "pc-pin";
const SWATCHES = [
    ["Green", "#3fcf8e"], ["Teal", "#2dd4bf"], ["Blue", "#4f9dff"], ["Violet", "#a78bfa"],
    ["Pink", "#f472b6"], ["Orange", "#fb8c4b"], ["Amber", "#f3b23e"], ["Slate", "#94a3b8"],
];

module.exports = class PinnedChannels {
    constructor() {
        // Saved order. Display order: ungrouped pins first (in this order), then each group in `groups` order with its
        // pins in this order. Grouping or reordering moves entries in this array; nothing else ever reorders it.
        this.pins = [];            // [{id, guildId, type, name, parentName, guildName, recipients, short?, color?, group?}]
        this.groups = [];          // [{id, name, color, collapsed}]
        this.els = new Map();      // pin id → bubble element
        this.chips = new Map();    // group id → chip element (the capsule's label)
        this.caps = new Map();     // group id → capsule backdrop element
        this.items = [];           // the row's current sequence: {kind: "pin"|"chip", pin?, group, el}
        this.hiddenPins = [];      // pins that did not fit (shown in the "+N" list)
        this.root = null;
        this.unpatches = [];
        this.menuHandlers = {};
        this.timers = new Set();
        this.found = null;         // {header, toolbar} last header used
        this.observed = null;
        this.onResize = () => this.scheduleLayout();
        this.onReadState = () => this.scheduleStates();
        this.onUsers = () => { this.snapshotsDue = true; this.scheduleStates(); }; // DM names and avatars come from UserStore
        this.badFaces = new Set(); // avatar URLs that failed to load: initials instead, not retried (bounded, cleared in stop)
        this.onSelected = () => this.selectedChanged();
        this.onChannels = () => this.channelsChanged();
        this.onDocDown = event => this.docDown(event);
        this.onDocKey = event => this.docKey(event);
    }

    // ---- lifecycle --------------------------------------------------------------------------------------
    start() {
        if (this.root || this.pollTimer || (this.listeners && this.listeners.length)) this.stop(); // started twice: replace, never stack
        this.ticks = 0;
        this.stats = {layouts: 0, measured: 0, states: 0, painted: 0, since: Date.now()}; // four counters, read by the debug summary
        this.polls = 0;
        this.listeners = [];
        try {
            this.findModules();
            if (!this.stores.ChannelStore) { toast("PinnedChannels: Discord's channel store was not found. Pins are off.", "warning"); return; }
            BdApi.DOM.addStyle("PinnedChannels", CSS);
            this.buildRoot();
            this.load();
            this.listen("ChannelStore", this.onChannels);
            this.listen("ReadStateStore", this.onReadState);
            this.listen("UserGuildSettingsStore", this.onReadState);
            this.listen("UserStore", this.onUsers);
            this.listen("SelectedChannelStore", this.onSelected);
            window.addEventListener("resize", this.onResize);
            this.resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(this.onResize) : null;
            this.mutationObserver = typeof MutationObserver === "function" ? new MutationObserver(records => this.mutated(records)) : null;
            this.htmlObserver = typeof MutationObserver === "function" ? new MutationObserver(this.onResize) : null;
            if (this.htmlObserver) this.htmlObserver.observe(document.documentElement, {attributes: true, attributeFilter: ["data-cv-nosidebar", "class"]});
            this.patchMenus();
            this.render();
            this.pollTimer = setInterval(() => this.poll(), POLL_MS);
        } catch (error) {
            console.error("[PinnedChannels] start failed", error);
            this.stop();
        }
        if (DEBUG) this.startDebug();
    }

    stop() {
        if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = 0; this.save(); }
        clearInterval(this.pollTimer);
        this.pollTimer = 0;
        if (this.debugTimer) clearInterval(this.debugTimer);
        this.debugTimer = 0;
        for (const t of this.timers) clearTimeout(t);
        this.timers.clear();
        if (this.layoutRaf) cancelAnimationFrame(this.layoutRaf);
        if (this.statesRaf) cancelAnimationFrame(this.statesRaf);
        clearTimeout(this.statesTimer);
        this.layoutRaf = this.statesRaf = this.statesTimer = 0;
        this.statesKey = this.layoutKey = null;
        this.snapshotsDue = false;
        this.lastOpen = null;
        this.badFaces.clear();
        if (this.cleanupDrag) this.cleanupDrag();
        window.removeEventListener("resize", this.onResize);
        document.removeEventListener("mousedown", this.onDocDown, true);
        document.removeEventListener("keydown", this.onDocKey, true);
        for (const obs of [this.resizeObserver, this.mutationObserver, this.htmlObserver]) if (obs) obs.disconnect();
        this.resizeObserver = this.mutationObserver = this.htmlObserver = null;
        this.observed = null;
        this.found = null;
        for (const [store, fn] of this.listeners || []) { try { store.removeChangeListener(fn); } catch (error) { /* store gone */ } }
        this.listeners = [];
        for (const unpatch of this.unpatches) { try { unpatch(); } catch (error) { /* already gone */ } }
        this.unpatches = [];
        this.menuHandlers = {};
        this.els.clear();
        this.chips.clear();
        this.caps.clear();
        this.items = [];
        this.hiddenPins = [];
        if (this.root) this.root.remove();
        this.root = this.row = this.capLayer = this.card = this.list = this.more = this.menu = this.editor = this.colors = this.marker = null;
        this.watchingOutside = false;
        this.drag = this.cardFor = null;
        BdApi.DOM.removeStyle("PinnedChannels");
    }

    findModules() {
        const W = BdApi.Webpack;
        const store = name => { try { return W.getStore(name) || null; } catch (error) { return null; } };
        this.stores = {};
        for (const name of ["ChannelStore", "GuildStore", "UserStore", "ReadStateStore", "SelectedChannelStore", "UserGuildSettingsStore"]) this.stores[name] = store(name);
        try { this.iconUtils = W.getByKeys("getChannelIconURL") || null; } catch (error) { this.iconUtils = null; }
    }

    listen(name, fn) {
        const store = this.stores[name];
        if (!store || typeof store.addChangeListener !== "function") return;
        try { store.addChangeListener(fn); this.listeners.push([store, fn]); } catch (error) { /* not a flux store */ }
    }

    later(fn, ms) {
        const t = setTimeout(() => { this.timers.delete(t); if (this.root) fn(); }, ms);
        this.timers.add(t);
        return t;
    }

    buildRoot() {
        this.root = el("div", "pc-root");
        this.root.style.zIndex = String(Z);
        this.row = el("div", "pc-row");
        this.row.setAttribute("role", "toolbar");
        this.row.setAttribute("aria-label", "Pinned channels");
        this.capLayer = el("div", "pc-caps"); // capsule backdrops, behind the items
        this.capLayer.setAttribute("aria-hidden", "true");
        this.row.appendChild(this.capLayer);
        this.more = el("button", "pc-bubble pc-more");
        this.more.type = "button";
        this.more.setAttribute("aria-haspopup", "true");
        this.more.setAttribute("aria-expanded", "false");
        this.row.appendChild(this.more);
        this.marker = el("div", "pc-drop");
        this.card = el("div", "pc-card");
        this.card.setAttribute("aria-hidden", "true");
        this.list = el("div", "pc-list");
        this.list.setAttribute("role", "menu");
        this.root.append(this.row, this.marker, this.card, this.list);
        this.row.addEventListener("click", event => this.rowClick(event));
        this.row.addEventListener("mousedown", event => this.rowMouseDown(event));
        this.row.addEventListener("contextmenu", event => this.rowContext(event));
        this.row.addEventListener("keydown", event => this.rowKey(event));
        this.row.addEventListener("mouseover", event => this.hover(event));
        this.row.addEventListener("mouseout", event => this.unhover(event));
        this.row.addEventListener("focusin", event => this.hover(event));
        this.row.addEventListener("focusout", () => this.hideCard());
        this.list.addEventListener("click", event => this.listClick(event));
        this.list.addEventListener("contextmenu", event => this.listContext(event));
        document.body.appendChild(this.root);
    }

    // ---- pins and groups --------------------------------------------------------------------------------
    canPin(channel) { return !!channel && PINNABLE.has(channel.type); }
    byId(id) { return this.pins.find(pin => pin.id === String(id)) || null; }
    isPinned(id) { return !!this.byId(id); }
    groupById(id) { return id ? this.groups.find(g => g.id === id) || null : null; }
    groupOf(pin) { return this.groupById(pin.group); }
    colorOf(pin) { const g = this.groupOf(pin); return g ? g.color : pin.color || null; }
    pinsOf(group) { return this.pins.filter(pin => (pin.group || null) === (group ? group.id : null)); }

    // [{group: null, pins}, {group, pins}, ...]: ungrouped first, then the groups in order.
    sections() {
        const out = [{group: null, pins: this.pins.filter(pin => !this.groupOf(pin))}];
        for (const group of this.groups) out.push({group, pins: this.pinsOf(group)});
        return out;
    }

    ordered() { return this.sections().reduce((all, sec) => all.concat(sec.pins), []); }

    pin(channel) {
        if (!this.canPin(channel) || this.isPinned(channel.id) || !this.root) return false;
        this.pins.push(Object.assign({id: String(channel.id)}, this.snapshot(channel)));
        this.save();
        this.render();
        toast("Pinned " + label(this.pins[this.pins.length - 1]) + " to the top bar");
        return true;
    }

    unpin(id) {
        const i = this.pins.findIndex(pin => pin.id === String(id));
        if (i < 0) return false;
        this.pins.splice(i, 1);
        this.pruneGroups();
        this.save();
        this.hideCard();
        this.render();
        if (this.listOpen()) this.openList();
        return true;
    }

    toggle(channel) { return this.isPinned(channel.id) ? this.unpin(channel.id) : this.pin(channel); }

    // Groups exist only while they hold pins.
    pruneGroups() {
        const used = new Set(this.pins.map(pin => pin.group).filter(Boolean));
        this.groups = this.groups.filter(g => used.has(g.id));
        for (const pin of this.pins) if (pin.group && !this.groupById(pin.group)) delete pin.group;
    }

    // Moves a pin to sit right after the last pin of `group` (null = the ungrouped section) and puts it in that group.
    placeIn(pin, group) {
        const i = this.pins.indexOf(pin);
        if (i < 0) return;
        this.pins.splice(i, 1);
        if (group) pin.group = group.id; else delete pin.group;
        const gid = group ? group.id : null;
        let at = -1;
        this.pins.forEach((p, j) => { if ((this.groupOf(p) ? p.group : null) === gid) at = j; });
        this.pins.splice(at + 1, 0, pin);
    }

    commit() { this.pruneGroups(); this.save(); this.render(); }

    setGroup(id, gid) {
        const pin = this.byId(id), group = this.groupById(gid);
        if (!pin || (group && pin.group === group.id) || (!group && !this.groupOf(pin))) return false;
        this.placeIn(pin, group);
        this.commit();
        return true;
    }

    newGroup(name, color) {
        const used = new Set(this.groups.map(g => g.color));
        const group = {id: "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: clip(name, GROUP_MAX) || "Group " + (this.groups.length + 1),
            color: validColor(color) || (SWATCHES.find(s => !used.has(s[1])) || SWATCHES[this.groups.length % SWATCHES.length])[1], collapsed: false};
        this.groups.push(group);
        return group;
    }

    newGroupWith(id, name) {
        const pin = this.byId(id);
        if (!pin) return null;
        const group = this.newGroup(name);
        this.placeIn(pin, group);
        this.commit();
        return group;
    }

    // Pins of the group join the ungrouped section (after the pins already there, in their order); the group goes.
    ungroup(gid) {
        const group = this.groupById(gid);
        if (!group) return false;
        for (const pin of this.pinsOf(group)) this.placeIn(pin, null);
        this.groups.splice(this.groups.indexOf(group), 1);
        this.commit();
        return true;
    }

    setCollapsed(gid, collapsed) {
        const group = this.groupById(gid);
        if (!group || group.collapsed === collapsed) return false;
        group.collapsed = collapsed;
        this.hideCard();
        this.commit();
        return true;
    }

    rename(kind, id, value) {
        if (kind === "group") {
            const group = this.groupById(id), name = clip(value, GROUP_MAX);
            if (!group || !name || name === group.name) return false;
            group.name = name;
        } else {
            const pin = this.byId(id), short = clip(value, SHORT_MAX);
            if (!pin || (pin.short || "") === short) return false;
            if (short) pin.short = short; else delete pin.short;
        }
        this.commit();
        return true;
    }

    recolor(kind, id, color) {
        color = color ? validColor(color) : null;
        if (kind === "group") {
            const group = this.groupById(id);
            if (!group || !color || group.color === color) return false;
            group.color = color;
        } else {
            const pin = this.byId(id);
            if (!pin || (pin.color || null) === color) return false;
            if (color) pin.color = color; else delete pin.color;
        }
        this.save();
        this.updateStates();
        return true;
    }

    // Moves pin `id` next to pin `targetId` (before or after it), joining the target's section.
    movePinNear(id, targetId, before) {
        const pin = this.byId(id), target = this.byId(targetId);
        if (!pin || !target || pin === target) return false;
        const was = JSON.stringify(this.pins.map(p => [p.id, p.group]));
        this.pins.splice(this.pins.indexOf(pin), 1);
        const tg = this.groupOf(target);
        if (tg) pin.group = tg.id; else delete pin.group;
        this.pins.splice(this.pins.indexOf(target) + (before ? 0 : 1), 0, pin);
        if (JSON.stringify(this.pins.map(p => [p.id, p.group])) === was) return false;
        this.commit();
        return true;
    }

    moveGroupNear(gid, targetGid, before) {
        const group = this.groupById(gid), target = this.groupById(targetGid);
        if (!group || !target || group === target) return false;
        const was = this.groups.map(g => g.id).join();
        this.groups.splice(this.groups.indexOf(group), 1);
        this.groups.splice(this.groups.indexOf(target) + (before ? 0 : 1), 0, group);
        if (this.groups.map(g => g.id).join() === was) return false;
        this.commit();
        return true;
    }

    // Alt+Left/Right: one step within the pin's section (or a group among the groups).
    step(kind, id, dir) {
        if (kind === "group") {
            const i = this.groups.findIndex(g => g.id === id), j = i + dir;
            if (i < 0 || j < 0 || j >= this.groups.length) return false;
            return this.moveGroupNear(id, this.groups[j].id, dir < 0);
        }
        const pin = this.byId(id);
        if (!pin) return false;
        const sec = this.pinsOf(this.groupOf(pin)), i = sec.indexOf(pin), j = i + dir;
        if (j < 0 || j >= sec.length) return false;
        return this.movePinNear(id, sec[j].id, dir < 0);
    }

    // What is remembered about a pinned channel, so it can be drawn and opened before (or without) the store.
    snapshot(channel, prev) {
        const S = this.stores;
        const guild = channel.guild_id && S.GuildStore ? S.GuildStore.getGuild(channel.guild_id) : null;
        const out = {guildId: channel.guild_id ? String(channel.guild_id) : null, type: channel.type, name: "", parentName: "", guildName: guild ? guild.name : "", recipients: []};
        if (channel.type === 1 || channel.type === 3) {
            out.recipients = (channel.recipients || channel.recipientIds || []).map(String).slice(0, 10);
            const names = out.recipients.map(id => S.UserStore && S.UserStore.getUser(id)).filter(Boolean).map(userName);
            // the recipients' users may not be in UserStore yet (startup): keep the remembered name rather than a placeholder
            out.name = channel.name || names.join(", ") || (prev && prev.name) || (channel.type === 1 ? "Direct message" : "Group DM");
        } else {
            out.name = channel.name || "unnamed";
            if (THREAD_TYPES.has(channel.type) && channel.parent_id) {
                const parent = S.ChannelStore.getChannel(channel.parent_id);
                out.parentName = parent ? parent.name : "";
            }
        }
        return out;
    }

    // Keeps the remembered names fresh (renames, a parent channel loading later). Never touches short/color/group.
    refreshSnapshots() {
        let changed = false;
        for (const pin of this.pins) {
            const channel = this.stores.ChannelStore.getChannel(pin.id);
            if (!channel) continue;
            const snap = this.snapshot(channel, pin);
            if (THREAD_TYPES.has(snap.type) && !snap.parentName) snap.parentName = pin.parentName || "";
            if (!snap.guildName) snap.guildName = pin.guildName || "";
            for (const key of Object.keys(snap)) {
                if (JSON.stringify(pin[key]) !== JSON.stringify(snap[key])) { pin[key] = snap[key]; changed = true; }
            }
        }
        if (changed) this.saveSoon();
        return changed;
    }

    // "ok" | "loading" (not in the store yet, still within the startup grace) | "missing" (shown dimmed, still clickable)
    status(pin) {
        if (this.stores.ChannelStore.getChannel(pin.id)) return "ok";
        return this.ticks < RESTORE_TRIES ? "loading" : "missing";
    }

    // ---- persistence ------------------------------------------------------------------------------------
    // Saved shape (v2): {version: 2, pins: [{id, guildId, type, name, parentName, guildName, recipients, short?, color?, group?}],
    // groups: [{id, name, color, collapsed}]}. v1 files ({pins: [...]} without version or groups) load unchanged.
    save() {
        clearTimeout(this.saveTimer);
        this.saveTimer = 0;
        const pins = this.pins.map(pin => {
            const out = {id: pin.id, guildId: pin.guildId, type: pin.type, name: pin.name, parentName: pin.parentName, guildName: pin.guildName, recipients: pin.recipients};
            if (pin.short) out.short = pin.short;
            if (pin.color) out.color = pin.color;
            if (pin.group) out.group = pin.group;
            return out;
        });
        const groups = this.groups.map(g => ({id: g.id, name: g.name, color: g.color, collapsed: !!g.collapsed}));
        BdApi.Data.save("PinnedChannels", "state", {version: 2, pins, groups});
    }

    saveSoon() {
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => { this.saveTimer = 0; this.save(); }, 1000);
    }

    // Saved pins are kept even when their channel is not in the store yet: Discord loads guild channels and
    // especially threads after startup, so nothing is dropped here (a missing one shows dimmed after the grace).
    // Pin order is kept exactly; only invalid or duplicate ids are skipped.
    load() {
        const saved = BdApi.Data.load("PinnedChannels", "state");
        const list = saved && Array.isArray(saved.pins) ? saved.pins : [];
        const groupList = saved && Array.isArray(saved.groups) ? saved.groups : [];
        this.groups = [];
        const gids = new Set();
        for (const g of groupList) {
            const id = g && typeof g.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(g.id) ? g.id : null;
            if (!id || gids.has(id)) continue;
            gids.add(id);
            this.groups.push({id, name: clip(g.name, GROUP_MAX) || "Group", color: validColor(g.color) || SWATCHES[this.groups.length % SWATCHES.length][1], collapsed: !!g.collapsed});
        }
        const seen = new Set();
        this.pins = [];
        for (const item of list) {
            const id = item && String(item.id);
            if (!id || !/^\d+$/.test(id) || seen.has(id)) continue;
            seen.add(id);
            const pin = {id, guildId: item.guildId ? String(item.guildId) : null, type: Number.isFinite(item.type) ? item.type : 0,
                name: String(item.name || ""), parentName: String(item.parentName || ""), guildName: String(item.guildName || ""),
                recipients: Array.isArray(item.recipients) ? item.recipients.map(String).slice(0, 10) : []};
            const short = clip(item.short, SHORT_MAX), color = validColor(item.color);
            if (short) pin.short = short;
            if (color) pin.color = color;
            if (typeof item.group === "string" && gids.has(item.group)) pin.group = item.group;
            this.pins.push(pin);
        }
        const groupsBefore = this.groups.length;
        this.pruneGroups();
        if (this.pins.length !== list.length || this.groups.length !== groupsBefore) this.save(); // invalid, duplicate or empty entries dropped
        this.refreshSnapshots();
    }

    // ---- store events -----------------------------------------------------------------------------------
    poll() {
        if (!this.root) return;
        this.ticks++;
        if (this.ticks === RESTORE_TRIES) this.updateStates(); // grace over: missing pins dim now
        if (!document.hidden && !this.drag) this.layout(this.ticks % FULL_LAYOUT_EVERY !== 0);
    }

    channelsChanged() {
        this.snapshotsDue = true; // coalesced: ChannelStore fires in bursts (guild loads)
        this.scheduleStates();
        this.scheduleLayout();
    }

    // Switching channels re-renders the header (new title length, maybe a new header element); Discord
    // renders asynchronously, so look again over the next few hundred ms.
    selectedChanged() {
        const S = this.stores.SelectedChannelStore;
        if (this.lastOpen && S && String(S.getChannelId()) === this.lastOpen) this.lastOpen = null; // the opened pin arrived: no later warning
        this.scheduleStates();
        this.scheduleLayout();
        for (const ms of [80, 250, 600]) this.later(() => this.layout(), ms);
        if (this.listOpen()) this.closeList();
    }

    mutated(records) {
        const toolbar = this.found && this.found.toolbar;
        if (records.every(r => toolbar && toolbar.contains(r.target))) return; // typing in the search box etc.
        this.scheduleLayout();
    }

    scheduleLayout() {
        if (this.layoutRaf || !this.root) return;
        this.layoutRaf = requestAnimationFrame(() => { this.layoutRaf = 0; if (!this.drag) this.layout(); });
    }

    // At most one pass per frame and per STATES_MIN_MS: a lone event repaints on the next frame, a burst is coalesced.
    scheduleStates() {
        if (this.statesRaf || this.statesTimer || !this.root) return;
        const run = () => {
            this.statesTimer = 0;
            this.statesRaf = requestAnimationFrame(() => {
                this.statesRaf = 0;
                this.statesAt = performance.now();
                if (this.snapshotsDue) { this.snapshotsDue = false; if (this.refreshSnapshots()) this.scheduleLayout(); }
                this.updateStates();
            });
        };
        const wait = STATES_MIN_MS - (performance.now() - (this.statesAt || 0));
        if (wait > 0) this.statesTimer = setTimeout(run, wait); else run();
    }

    // ---- finding the main chat header -------------------------------------------------------------------
    findHeader() {
        const cached = this.found;
        if (cached && ++this.polls % FULL_SEARCH_EVERY && cached.header.isConnected && cached.toolbar.isConnected && usable(cached.header)) return cached;
        let best = null, bestLeft = Infinity;
        for (const header of document.querySelectorAll(DOM.header.join(","))) {
            if (header.closest(DOM.exclude) || !usable(header)) continue;
            const toolbar = firstMatch(header, DOM.toolbar);
            if (!toolbar || !visible(toolbar)) continue;
            const left = header.getBoundingClientRect().left;
            // the same bar can match two candidates (section and its inner container): keep the inner one
            if (left < bestLeft - 0.5 || (Math.abs(left - bestLeft) <= 0.5 && best && best.header.contains(header))) { best = {header, toolbar}; bestLeft = left; }
        }
        this.found = best;
        return best;
    }

    // True while another app layer (user settings and the like) covers the base layer, or the header is hidden.
    covered(header) {
        const layer = header.closest(DOM.layer);
        if (layer) {
            if (layer.getAttribute("aria-hidden") === "true") return true;
            const style = getComputedStyle(layer);
            if (style.visibility === "hidden" || style.display === "none") return true;
        }
        const r = header.getBoundingClientRect();
        const x = r.left + Math.min(24, r.width / 2), y = r.top + r.height / 2;
        const hits = typeof document.elementsFromPoint === "function" ? document.elementsFromPoint(x, y) : [document.elementFromPoint(x, y)];
        const hit = hits.find(node => node && !(this.root && this.root.contains(node)));
        if (!hit || header.contains(hit)) return false;
        const hitLayer = hit.closest(DOM.layer);
        return !!(layer && hitLayer && hitLayer !== layer && hitLayer.parentElement === layer.parentElement);
    }

    observe(found) {
        if (this.observed && this.observed.header === found.header && this.observed.toolbar === found.toolbar) return;
        this.observed = found;
        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver.observe(found.header);
            this.resizeObserver.observe(found.toolbar);
            if (found.header.parentElement) this.resizeObserver.observe(found.header.parentElement);
        }
        if (this.mutationObserver) {
            this.mutationObserver.disconnect();
            this.mutationObserver.observe(found.header, {childList: true, subtree: true, characterData: true});
        }
    }

    // ---- layout -----------------------------------------------------------------------------------------
    // Fixed-position overlay placed from the header's rects (not inserted into Discord's header: React owns
    // that tree and re-creates it on channel switches). Left limit: the title side's rightmost glyph/icon;
    // right limit: the toolbar's leftmost button. Items are measured (pills and chips have their own widths);
    // as many as fit from the left, then a "+N" bubble for the rest.
    // idle (the 500 ms poll): when the header, toolbar and window have not moved, skip the measuring; title edits and
    // resizes arrive through the observers as full passes, and every FULL_LAYOUT_EVERY-th poll measures anyway.
    layout(idle) {
        if (!this.root) return;
        const found = this.items.length ? this.findHeader() : null;
        if (!found || this.covered(found.header)) { this.layoutKey = null; return this.hideRow(); }
        this.observe(found);
        const box = found.header.getBoundingClientRect();
        const toolLeft = toolbarLeft(found.toolbar);
        const tb = found.toolbar.getBoundingClientRect(); // centred on the toolbar icons (the section is 49 tall, the icons 32)
        const key = [box.left, box.top, box.width, box.height, toolLeft, tb.top, tb.height, window.innerWidth, this.items.length].join();
        this.stats.layouts++;
        if (idle && key === this.layoutKey && found.header === this.layoutHeader) return;
        this.stats.measured++;
        this.layoutKey = key;
        this.layoutHeader = found.header;
        const titleRight = contentRight(found.header, found.toolbar, box);
        const lo = Math.max(box.left, titleRight + EDGE_GAP), hi = Math.min(box.right, toolLeft - EDGE_GAP);
        // measure: everything shown for one synchronous pass (no paint in between)
        for (const it of this.items) toggleClass(it.el, "pc-off", false);
        toggleClass(this.more, "pc-off", false);
        this.paintMoreText("+" + this.ordered().length);
        const meta = this.items.map(it => ({w: boxWidth(it.el), gid: it.group ? it.group.id : null, chip: it.kind === "chip"}));
        const moreW = boxWidth(this.more);
        let k = fitRow(meta, hi - lo, moreW);
        // a group label whose pins all overflow goes to the list with them
        if (k > 0 && k < this.items.length && this.items[k - 1].kind === "chip" && !this.items[k - 1].group.collapsed) k--;
        const plan = planRow(meta, k);
        const hiddenItems = this.items.slice(k);
        this.hiddenPins = [];
        for (const it of hiddenItems) {
            if (it.kind === "pin") this.hiddenPins.push(it.pin);
            else if (it.group.collapsed) this.hiddenPins.push(...this.pinsOf(it.group));
        }
        if (!k && !this.hiddenPins.length) return this.hideRow();
        if (!k && hi - lo < moreW) return this.hideRow();
        this.items.forEach((it, i) => toggleClass(it.el, "pc-off", i >= k));
        const overflow = this.hiddenPins.length > 0;
        toggleClass(this.more, "pc-off", !overflow);
        if (overflow) this.updateMore();
        let width = plan.width;
        if (overflow) width += (k ? (plan.endsInCap ? CAP_GAP : GAP) : 0) + boxWidth(this.more);
        // Placed from the row's right edge (the row hugs the toolbar): offsets of everything right of a change stay put,
        // so collapsing, reordering or a new pin slides the items on its left instead of jumping the whole row.
        this.items.forEach((it, i) => { if (i < k) setStyle(it.el, "right", px(width - plan.xs[i] - meta[i].w)); });
        if (overflow) setStyle(this.more, "right", "0px");
        this.paintCaps(plan.caps, width);
        const x = ALIGN === "right" ? hi - width : lo;
        const y = Math.round((tb.height > 0 ? tb.top + tb.height / 2 : box.top + box.height / 2) - CAP_H / 2);
        setStyle(this.row, "left", px(x));
        setStyle(this.row, "top", y + "px");
        setStyle(this.row, "width", px(width));
        toggleClass(this.row, "pc-on", true);
        this.limits = {lo, hi, titleRight, toolLeft, header: rectOf(box)};
        if (!overflow && this.listOpen()) this.closeList();
    }

    // One backdrop per group with visible members, from the planned edges; the others are hidden.
    paintCaps(caps, width) {
        const want = new Set();
        for (const c of caps) {
            const group = this.groupById(c.gid);
            if (!group) continue;
            want.add(c.gid);
            let cap = this.caps.get(c.gid);
            if (!cap) { cap = el("div", "pc-cap"); cap.setAttribute("data-pc-group", c.gid); this.caps.set(c.gid, cap); }
            if (cap.parentNode !== this.capLayer) this.capLayer.appendChild(cap);
            paintColor(cap, group.color);
            toggleClass(cap, "pc-collapsed", !!group.collapsed);
            const chip = this.chips.get(c.gid);
            toggleClass(cap, "pc-active", !!(chip && chip.classList.contains("pc-active")));
            setStyle(cap, "right", px(width - c.right));
            setStyle(cap, "width", px(c.right - c.left));
            toggleClass(cap, "pc-off", false);
        }
        for (const [gid, cap] of this.caps) {
            if (!this.groupById(gid)) { cap.remove(); this.caps.delete(gid); }
            else if (!want.has(gid)) toggleClass(cap, "pc-off", true);
        }
    }

    hideRow() {
        this.hiddenPins = [];
        if (this.row) toggleClass(this.row, "pc-on", false);
        this.hideCard();
        if (this.listOpen()) this.closeList();
    }

    rowOn() { return !!(this.row && this.row.classList.contains("pc-on")); }
    shownEl(node) { return !!node && node.isConnected && this.row.contains(node) && !node.classList.contains("pc-off") && this.rowOn(); }

    // ---- rendering --------------------------------------------------------------------------------------
    // Builds the row's sequence (ungrouped pins, then per group: chip + pins unless collapsed), reusing one element
    // per pin and per group so hover and focus survive, then lays out.
    render() {
        if (!this.root) return;
        const items = [];
        for (const sec of this.sections()) {
            if (sec.group) {
                if (!sec.pins.length) continue;
                items.push({kind: "chip", group: sec.group, el: this.chipEl(sec.group)});
                if (sec.group.collapsed) continue;
            }
            for (const pin of sec.pins) items.push({kind: "pin", pin, group: sec.group, el: this.pinEl(pin)});
        }
        for (const [id, node] of this.els) if (!this.isPinned(id)) { node.remove(); this.els.delete(id); }
        for (const [id, node] of this.chips) if (!this.groupById(id)) { node.remove(); this.chips.delete(id); }
        const keep = new Set(items.map(it => it.el));
        for (const node of Array.from(this.row.children)) if (node !== this.more && node !== this.capLayer && !keep.has(node)) node.remove();
        if (this.row.firstChild !== this.capLayer) this.row.insertBefore(this.capLayer, this.row.firstChild);
        let prev = this.capLayer;
        for (const it of items) {
            const want = prev.nextSibling;
            if (it.el !== want) this.row.insertBefore(it.el, want);
            prev = it.el;
        }
        if (this.more.previousSibling !== prev || this.more.nextSibling) this.row.appendChild(this.more);
        this.items = items;
        this.statesKey = null; // new or moved nodes: paint them all
        this.updateStates();
        this.layout();
    }

    pinEl(pin) {
        let node = this.els.get(pin.id);
        if (!node) {
            node = el("button", "pc-bubble");
            node.type = "button";
            node.setAttribute("data-pc-id", pin.id);
            this.els.set(pin.id, node);
        }
        return node;
    }

    chipEl(group) {
        let node = this.chips.get(group.id);
        if (!node) {
            node = el("button", "pc-chip");
            node.type = "button";
            node.setAttribute("data-pc-group", group.id);
            node.append(el("span", "pc-chip-name"), el("span", "pc-chip-count"));
            this.chips.set(group.id, node);
        }
        return node;
    }

    // Short name (pill when longer than 2), else avatar for DMs, group DM icon, else initials.
    face(pin) {
        if (pin.short) return {text: pin.short, pill: Array.from(pin.short).length > 2};
        const S = this.stores;
        try {
            if (pin.type === 1 && pin.recipients[0] && S.UserStore) {
                const user = S.UserStore.getUser(pin.recipients[0]);
                const src = user && typeof user.getAvatarURL === "function" ? user.getAvatarURL(undefined, 64) : null;
                if (src && !this.badFaces.has(src)) return {src};
            }
            if (pin.type === 3) {
                const channel = S.ChannelStore.getChannel(pin.id);
                if (channel && channel.icon && this.iconUtils && typeof this.iconUtils.getChannelIconURL === "function") {
                    const src = this.iconUtils.getChannelIconURL({id: channel.id, icon: channel.icon, size: 64});
                    if (src && !this.badFaces.has(src)) return {src};
                }
            }
        } catch (error) { /* fall back to initials */ }
        return {text: initials(pin.name)};
    }

    paintFace(node, face) {
        const key = face.src ? "img:" + face.src : (face.pill ? "pill:" : "txt:") + face.text;
        toggleClass(node, "pc-pill", !!face.pill);
        if (node.getAttribute("data-face") === key) return;
        node.setAttribute("data-face", key);
        const old = node.querySelector(".pc-face");
        if (old) old.remove();
        let inner;
        if (face.src) {
            inner = el("img", "pc-face pc-avatar");
            inner.alt = "";
            inner.draggable = false;
            inner.src = face.src;
            inner.addEventListener("error", () => {
                if (this.badFaces.size >= 50) this.badFaces.clear();
                this.badFaces.add(face.src);
                if (inner.isConnected) { node.removeAttribute("data-face"); this.paintFace(node, {text: initials((this.byId(node.getAttribute("data-pc-id")) || {}).name)}); } }, {once: true});
        } else {
            inner = el("span", "pc-face pc-initials", face.text);
            toggleClass(inner, "pc-long", !face.pill && Array.from(face.text).length > 2);
        }
        node.insertBefore(inner, node.firstChild);
    }

    info(pin) {
        let unread = false, mentions = 0, muted = false;
        const R = this.stores.ReadStateStore;
        try {
            if (R) { unread = !!R.hasUnread(pin.id); mentions = Number(R.getMentionCount(pin.id)) || 0; }
            const M = this.stores.UserGuildSettingsStore;
            if (M && typeof M.isChannelMuted === "function" && pin.guildId) muted = !!M.isChannelMuted(pin.guildId, pin.id);
        } catch (error) { /* read state unknown */ }
        const selected = this.stores.SelectedChannelStore ? this.stores.SelectedChannelStore.getChannelId() : null;
        return {unread: unread && !muted, mentions, muted, active: String(selected) === pin.id, status: this.status(pin)};
    }

    // Unread/mentions/active summed over some pins (collapsed chip, "+N").
    rollup(pins) {
        let mentions = 0, unread = false, active = false;
        for (const pin of pins) { const s = this.info(pin); mentions += s.mentions; unread = unread || s.unread; active = active || s.active; }
        return {mentions, unread, active};
    }

    updateStates() {
        if (!this.root) return;
        // Store events mostly change nothing we show: compare everything the row, card and list draw from, and stop early.
        const rows = this.pins.map(pin => ({pin, s: this.info(pin), group: this.groupOf(pin), color: this.colorOf(pin), face: this.face(pin)}));
        const key = JSON.stringify([rows.map(r => [r.pin.id, !!this.els.get(r.pin.id), r.s, r.group ? r.group.id : 0, r.color, r.face, labelText(r.pin), crumb(r.pin)]),
            this.groups.map(g => [g.id, g.name, g.color, !!g.collapsed, !!this.chips.get(g.id), !!this.caps.get(g.id)]), this.hiddenPins.map(p => p.id), this.cardFor || 0, this.listOpen()]);
        this.stats.states++;
        if (key === this.statesKey) return;
        this.statesKey = key;
        this.stats.painted++;
        let reweighed = false;
        for (const {pin, s, group, color, face} of rows) {
            const node = this.els.get(pin.id);
            if (!node) continue;
            this.paintFace(node, face);
            paintColor(node, color);
            toggleClass(node, "pc-in-cap", !!group);
            toggleClass(node, "pc-active", s.active);
            toggleClass(node, "pc-missing", s.status === "missing");
            toggleClass(node, "pc-has-unread", s.unread && !s.mentions);
            toggleClass(node, "pc-has-mention", s.mentions > 0);
            const unread = s.unread || s.mentions > 0; // bright, heavier text: changes the width, so lay out again
            if (node.classList.contains("pc-unread") !== unread) { toggleClass(node, "pc-unread", unread); reweighed = true; }
            if (s.active) node.setAttribute("aria-current", "page"); else node.removeAttribute("aria-current");
            setMark(node, s);
            const text = [labelText(pin), crumb(pin), group ? "group " + group.name : "", statusText(s)].filter(Boolean).join(", ");
            if (node.getAttribute("aria-label") !== text) node.setAttribute("aria-label", text);
        }
        for (const group of this.groups) {
            const node = this.chips.get(group.id);
            if (!node) continue;
            const pins = this.pinsOf(group), r = this.rollup(pins);
            const name = node.querySelector(".pc-chip-name"), count = node.querySelector(".pc-chip-count");
            if (name.textContent !== group.name) name.textContent = group.name;
            const n = String(pins.length);
            if (count.textContent !== n) count.textContent = n;
            paintColor(node, group.color);
            toggleClass(node, "pc-collapsed", !!group.collapsed);
            const shown = group.collapsed ? r : {mentions: 0, unread: false, active: false}; // expanded: each bubble shows its own
            toggleClass(node, "pc-active", shown.active);
            toggleClass(node, "pc-unread", shown.unread || shown.mentions > 0);
            const cap = this.caps.get(group.id);
            if (cap) { toggleClass(cap, "pc-active", shown.active); paintColor(cap, group.color); }
            setMark(node, shown);
            node.setAttribute("aria-expanded", String(!group.collapsed));
            const text = "Group " + group.name + ", " + pins.length + " pin" + (pins.length === 1 ? "" : "s") + (group.collapsed ? ", collapsed" : "") +
                (shown.mentions ? ", " + shown.mentions + " mention" + (shown.mentions === 1 ? "" : "s") : shown.unread ? ", unread" : "");
            if (node.getAttribute("aria-label") !== text) node.setAttribute("aria-label", text);
        }
        if (this.hiddenPins.length) this.updateMore();
        if (reweighed) this.scheduleLayout();
        if (this.cardFor) this.showCard(this.cardFor);
        if (this.listOpen()) this.fillList();
    }

    paintMoreText(text) {
        let face = this.more.querySelector(".pc-face");
        if (!face) { face = el("span", "pc-face pc-initials"); this.more.insertBefore(face, this.more.firstChild); }
        if (face.textContent !== text) face.textContent = text;
        toggleClass(this.more, "pc-pill", Array.from(text).length > 2);
    }

    // "+N" with the hidden pins' marks rolled up: their mentions summed, else a dot if any is unread.
    updateMore() {
        const hidden = this.hiddenPins, r = this.rollup(hidden);
        this.paintMoreText("+" + hidden.length);
        toggleClass(this.more, "pc-active", r.active);
        toggleClass(this.more, "pc-has-mention", r.mentions > 0);
        toggleClass(this.more, "pc-has-unread", r.unread && !r.mentions);
        setMark(this.more, r);
        const text = hidden.length + " more pinned" + (r.mentions ? ", " + r.mentions + " mention" + (r.mentions === 1 ? "" : "s") : r.unread ? ", unread" : "");
        if (this.more.getAttribute("aria-label") !== text) this.more.setAttribute("aria-label", text);
    }

    // ---- hover card -------------------------------------------------------------------------------------
    target(event) {
        const node = event.target.closest && event.target.closest(".pc-bubble[data-pc-id], .pc-chip");
        return node && this.row.contains(node) ? node : null;
    }

    keyOf(node) { return node.hasAttribute("data-pc-group") ? "g:" + node.getAttribute("data-pc-group") : node.getAttribute("data-pc-id"); }

    hover(event) {
        if (this.drag) return;
        const node = this.target(event);
        if (!node || (event.type === "focusin" && !node.matches(":focus-visible"))) return;
        const key = this.keyOf(node);
        clearTimeout(this.cardTimer);
        if (this.cardFor) { this.showCard(key); return; } // already showing: follow the pointer at once
        this.cardTimer = this.later(() => this.showCard(key), CARD_DELAY);
    }

    unhover(event) {
        const node = this.target(event);
        if (node && !(event.relatedTarget && node.contains(event.relatedTarget))) {
            // leaving one item for its neighbour keeps the card (it moves); leaving the row hides it
            const next = event.relatedTarget && event.relatedTarget.closest && event.relatedTarget.closest(".pc-bubble[data-pc-id], .pc-chip");
            if (!next || !this.row.contains(next)) this.hideCard();
        }
    }

    // key: a pin id, or "g:<group id>" for a chip.
    showCard(key) {
        const isGroup = String(key).startsWith("g:");
        const group = isGroup ? this.groupById(key.slice(2)) : null, pin = isGroup ? null : this.byId(key);
        const node = group ? this.chips.get(group.id) : pin ? this.els.get(pin.id) : null;
        if ((!pin && !group) || !this.shownEl(node) || this.popupOpen()) return this.hideCard();
        this.cardFor = key;
        let lines;
        if (group) {
            const pins = this.pinsOf(group), r = this.rollup(pins);
            lines = [["pc-card-name", group.name, group.color], ["pc-card-crumb", pins.length + " pinned" + (group.collapsed ? " · collapsed" : "")],
                ["pc-card-status pc-st-" + (r.mentions ? "mention" : r.unread ? "unread" : "none"), group.collapsed ? statusText(Object.assign({status: "ok"}, r, {active: false})) : ""],
                ["pc-card-hint", "Click to " + (group.collapsed ? "expand" : "collapse") + " · drag to reorder groups · right-click for options"]];
        } else {
            const s = this.info(pin), g = this.groupOf(pin);
            lines = [["pc-card-name", labelText(pin)], ["pc-card-crumb", crumb(pin)], ["pc-card-group", g ? "Group: " + g.name : "", g ? g.color : null],
                ["pc-card-status pc-st-" + statusKind(s), statusText(s)], ["pc-card-hint", "Click to open · drag to reorder · right-click for options"]];
        }
        const key2 = JSON.stringify(lines);
        if (this.card.getAttribute("data-key") !== key2) {
            this.card.setAttribute("data-key", key2);
            this.card.textContent = "";
            for (const [cls, text, color] of lines) {
                if (!text) continue;
                const line = el("div", cls, text);
                if (color) { const dot = el("span", "pc-card-dot"); dot.style.setProperty("--pc-color", color); line.insertBefore(dot, line.firstChild); }
                this.card.appendChild(line);
            }
        }
        toggleClass(this.card, "pc-on", true);
        const r = node.getBoundingClientRect(), rr = this.row.getBoundingClientRect(); // below the whole row, never over it
        this.place(this.card, {left: r.left, right: r.right, width: r.width, top: rr.top, bottom: rr.bottom}, "center");
    }

    hideCard() {
        clearTimeout(this.cardTimer);
        this.cardFor = null;
        if (this.card) toggleClass(this.card, "pc-on", false);
    }

    // Puts a popup below `anchor` (above when there is no room), centred or right-aligned, inside the window.
    place(popup, anchor, align) {
        const pw = popup.offsetWidth, ph = popup.offsetHeight, W = window.innerWidth, H = window.innerHeight;
        const below = anchor.bottom + CARD_GAP + ph <= H - MARGIN || anchor.top - CARD_GAP - ph < MARGIN;
        const left = align === "right" ? anchor.right - pw : anchor.left + anchor.width / 2 - pw / 2;
        setStyle(popup, "left", Math.round(clamp(left, MARGIN, W - pw - MARGIN)) + "px");
        setStyle(popup, "top", Math.round(below ? anchor.bottom + CARD_GAP : anchor.top - CARD_GAP - ph) + "px");
    }

    // ---- input ------------------------------------------------------------------------------------------
    rowClick(event) {
        if (this.suppressClick) { this.suppressClick = false; return; }
        const node = event.target.closest && event.target.closest(".pc-bubble, .pc-chip");
        if (!node) return;
        if (node === this.more) { this.listOpen() ? this.closeList() : this.openList(); return; }
        if (node.hasAttribute("data-pc-group")) { const g = this.groupById(node.getAttribute("data-pc-group")); if (g) this.setCollapsed(g.id, !g.collapsed); return; }
        this.open(node.getAttribute("data-pc-id"));
    }

    rowContext(event) {
        const node = this.target(event);
        if (!node) return;
        event.preventDefault();
        event.stopPropagation();
        this.hideCard();
        if (node.hasAttribute("data-pc-group")) this.groupMenu(event, node.getAttribute("data-pc-group"));
        else this.pinMenu(event, node.getAttribute("data-pc-id"));
    }

    // Alt+Left / Alt+Right moves the focused bubble within its section, or the focused chip's group among the groups.
    rowKey(event) {
        const node = this.target(event);
        if (!node || !event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
        event.preventDefault();
        event.stopPropagation();
        const isGroup = node.hasAttribute("data-pc-group"), id = isGroup ? node.getAttribute("data-pc-group") : node.getAttribute("data-pc-id");
        if (this.step(isGroup ? "group" : "pin", id, event.key === "ArrowLeft" ? -1 : 1)) {
            const again = isGroup ? this.chips.get(id) : this.els.get(id);
            if (again) again.focus();
        }
    }

    // Press and move sideways = drag. A bubble drops next to the nearest other bubble (joining its section) or onto
    // a group label (joining that group); a label drags its whole capsule before/after another group. A line or a
    // highlighted capsule shows where.
    rowMouseDown(event) {
        const node = this.target(event);
        if (!node || event.button !== 0 || !this.shownEl(node)) return;
        event.preventDefault(); // no text selection / focus steal from the message box
        const isGroup = node.hasAttribute("data-pc-group");
        const id = isGroup ? node.getAttribute("data-pc-group") : node.getAttribute("data-pc-id");
        const startX = event.clientX, rowBox = this.row.getBoundingClientRect(), nodeBox = node.getBoundingClientRect();
        const shown = this.items.filter(it => this.shownEl(it.el)).map(it => Object.assign({r: it.el.getBoundingClientRect()}, it));
        // group spans: the capsules (label to the last shown pin of that group)
        const spans = shown.filter(it => it.kind === "chip").map(chip => {
            const cap = this.caps.get(chip.group.id), r = cap ? cap.getBoundingClientRect() : chip.r;
            return {group: chip.group, left: r.left, right: r.right};
        });
        // what moves with the pointer: a pin alone, or a whole capsule (backdrop, label, its shown pins)
        const moving = isGroup ? [this.caps.get(id)].concat(shown.filter(it => it.group && it.group.id === id).map(it => it.el)).filter(Boolean) : [node];
        let dragging = false, drop = null, lit = null;
        const lightChip = chip => { if (lit !== chip) { if (lit) toggleClass(lit, "pc-drop-target", false); lit = chip; if (chip) toggleClass(chip, "pc-drop-target", true); } };
        const showMarker = x => { if (x === null) { toggleClass(this.marker, "pc-on", false); return; } setStyle(this.marker, "left", Math.round(x - 1) + "px"); setStyle(this.marker, "top", Math.round(rowBox.top + (CAP_H - SEG_H) / 2) + "px"); toggleClass(this.marker, "pc-on", true); };
        const move = ev => {
            const dx = ev.clientX - startX;
            if (!dragging && Math.abs(dx) < DRAG_START) return;
            if (!dragging) { dragging = true; this.drag = {id, isGroup}; this.hideCard(); toggleClass(this.row, "pc-dragging", true); for (const n of moving) toggleClass(n, n === node || n.classList.contains("pc-cap") ? "pc-lifted" : "pc-moving", true); }
            const shift = clamp(dx, rowBox.left - nodeBox.left - 8, rowBox.right - nodeBox.right + 8);
            for (const n of moving) n.style.transform = "translateX(" + Math.round(shift) + "px)";
            const x = ev.clientX;
            drop = null;
            if (isGroup) {
                let best = null;
                for (const sp of spans) if (sp.group.id !== id) { const d = Math.abs(x - (sp.left + sp.right) / 2); if (!best || d < best.d) best = {sp, d}; }
                if (best) { const before = x < (best.sp.left + best.sp.right) / 2; drop = {group: best.sp.group.id, before}; showMarker(before ? best.sp.left - CAP_GAP / 2 : best.sp.right + CAP_GAP / 2); }
                else showMarker(null);
                return;
            }
            const chip = shown.find(it => it.kind === "chip" && x >= it.r.left - 2 && x <= it.r.right + 2);
            if (chip) { drop = {chip: chip.group.id}; lightChip(this.caps.get(chip.group.id) || chip.el); showMarker(null); return; }
            lightChip(null);
            let best = null;
            for (const it of shown) if (it.kind === "pin" && it.pin.id !== id) { const c = (it.r.left + it.r.right) / 2, d = Math.abs(x - c); if (!best || d < best.d) best = {it, d, c}; }
            if (best) { const before = x < best.c; drop = {pin: best.it.pin.id, before}; showMarker(before ? best.it.r.left - GAP / 2 : best.it.r.right + GAP / 2); }
            else showMarker(null);
        };
        const done = () => {
            for (const n of moving) { n.style.transform = ""; toggleClass(n, "pc-lifted", false); toggleClass(n, "pc-moving", false); }
            lightChip(null);
            showMarker(null);
            toggleClass(this.row, "pc-dragging", false);
            this.drag = null;
            if (!dragging) return;
            this.suppressClick = true;
            this.later(() => { this.suppressClick = false; }, 0);
            if (!drop) return this.layout();
            if (isGroup) this.moveGroupNear(id, drop.group, drop.before);
            else if (drop.chip) this.setGroup(id, drop.chip);
            else this.movePinNear(id, drop.pin, drop.before);
            this.layout();
        };
        this.track(move, done);
    }

    track(move, done) {
        const up = () => { cleanup(); done(); };
        const cleanup = () => {
            document.removeEventListener("mousemove", move);
            document.removeEventListener("mouseup", up);
            window.removeEventListener("blur", up);
            this.cleanupDrag = null;
        };
        if (this.cleanupDrag) this.cleanupDrag();
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", up);
        window.addEventListener("blur", up);
        this.cleanupDrag = cleanup;
    }

    // Opens the pinned channel as the main chat, with the same router call ChannelPanes' "open in main view" uses.
    // A thread that is not loaded (archived) is opened by its saved server id; if Discord does not switch to it,
    // a toast says so.
    open(id) {
        const pin = this.byId(id);
        if (!pin) return false;
        const channel = this.stores.ChannelStore.getChannel(pin.id);
        const guildId = channel ? channel.guild_id : pin.guildId;
        const go = this.navFn();
        this.closeList();
        this.hideCard();
        if (!go) { toast("Could not open " + label(pin) + ": Discord's navigation was not found", "error"); return false; }
        if (!channel && guildId === undefined) { toast(label(pin) + " was not found", "warning"); return false; }
        this.lastOpen = pin.id; // before navigating: the switch can happen synchronously inside go()
        const S = this.stores.SelectedChannelStore;
        try { go("/channels/" + (guildId || "@me") + "/" + pin.id); } catch (error) { this.lastOpen = null; toast("Could not open " + label(pin), "error"); return false; }
        if (S && String(S.getChannelId()) === pin.id) this.lastOpen = null; // already there (or switched synchronously)
        this.later(() => {
            const now = this.stores.SelectedChannelStore ? String(this.stores.SelectedChannelStore.getChannelId()) : pin.id;
            if (this.lastOpen === pin.id && now !== pin.id) toast("Could not open " + label(pin) + ". It may be archived, deleted, or you no longer have access.", "warning");
        }, OPEN_CHECK_MS);
        return true;
    }

    // Discord's router transition, looked up on first use (same lookup as ChannelPanes).
    navFn() {
        if (this.nav) return this.nav;
        try {
            const mod = BdApi.Webpack.getByKeys("transitionTo", "replaceWith");
            if (mod && typeof mod.transitionTo === "function") this.nav = path => mod.transitionTo(path);
        } catch (error) { /* try the bare export */ }
        if (!this.nav) {
            try {
                const fn = BdApi.Webpack.getModule(m => typeof m === "function" && String(m).includes("Transitioning to"), {searchExports: true});
                if (fn) this.nav = path => fn(path);
            } catch (error) { /* stays null */ }
        }
        return this.nav || null;
    }

    // ---- menus ------------------------------------------------------------------------------------------
    anchorFor(kind, id) {
        const node = kind === "group" ? this.chips.get(id) : this.els.get(id);
        if (this.shownEl(node)) return node.getBoundingClientRect();
        if (this.shownEl(this.more)) return this.more.getBoundingClientRect();
        return this.row.getBoundingClientRect();
    }

    pinMenu(event, id) {
        const pin = this.byId(id);
        if (!pin) return;
        const g = this.groupOf(pin);
        const groupItems = this.groups.map(group => ({type: "toggle", id: "pc-g-" + group.id, label: group.name, checked: pin.group === group.id, action: () => this.setGroup(pin.id, group.id)}));
        if (groupItems.length) groupItems.push({type: "separator"});
        groupItems.push({type: "text", id: "pc-g-new", label: "New group…", action: () => this.later(() => this.editName("newgroup", pin.id), 0)});
        groupItems.push({type: "text", id: "pc-g-none", label: "Remove from group", disabled: !g, action: () => this.setGroup(pin.id, null)});
        const items = [
            {type: "text", id: "pc-open", label: "Open", action: () => this.open(pin.id)},
            {type: "text", id: "pc-rename", label: "Rename…", action: () => this.later(() => this.editName("pin", pin.id), 0)},
            {type: "submenu", id: "pc-group", label: "Group", items: groupItems},
        ];
        if (!g) items.push({type: "text", id: "pc-colour", label: "Colour…", action: () => this.later(() => this.editColor("pin", pin.id), 0)});
        items.push({type: "separator"}, {type: "text", id: "pc-unpin", label: "Unpin", danger: true, action: () => this.unpin(pin.id)});
        this.contextMenu(event, items);
    }

    groupMenu(event, gid) {
        const group = this.groupById(gid);
        if (!group) return;
        this.contextMenu(event, [
            {type: "text", id: "pc-g-rename", label: "Rename…", action: () => this.later(() => this.editName("group", group.id), 0)},
            {type: "text", id: "pc-g-colour", label: "Colour…", action: () => this.later(() => this.editColor("group", group.id), 0)},
            {type: "text", id: "pc-g-fold", label: group.collapsed ? "Expand" : "Collapse", action: () => this.setCollapsed(group.id, !group.collapsed)},
            {type: "separator"},
            {type: "text", id: "pc-g-ungroup", label: "Ungroup", danger: true, action: () => this.ungroup(group.id)},
        ]);
    }

    contextMenu(event, items) {
        this.closePopups();
        const CM = BdApi.ContextMenu;
        try {
            if (CM && typeof CM.open === "function" && typeof CM.buildMenu === "function") { CM.open(event, CM.buildMenu(items)); return; }
        } catch (error) { console.error("[PinnedChannels] context menu failed", error); }
        this.fallbackMenu(event, items);
    }

    // Only when BetterDiscord's menu API is missing: a minimal menu of our own (submenus shown inline, indented).
    fallbackMenu(event, items) {
        this.menu = el("div", "pc-menu");
        this.menu.setAttribute("role", "menu");
        const add = (list, depth) => {
            for (const item of list) {
                if (item.type === "separator") { this.menu.appendChild(el("div", "pc-menu-sep")); continue; }
                if (item.type === "submenu") { this.menu.appendChild(el("div", "pc-menu-head", item.label)); add(item.items || [], depth + 1); continue; }
                const b = el("button", "pc-menu-item" + (item.danger ? " pc-danger" : "") + (depth ? " pc-menu-sub" : ""), (item.type === "toggle" ? (item.checked ? "✓ " : "  ") : "") + item.label);
                b.type = "button";
                b.setAttribute("role", "menuitem");
                if (item.disabled) b.setAttribute("aria-disabled", "true");
                else b.addEventListener("click", () => { this.closeMenu(); item.action(); });
                this.menu.appendChild(b);
            }
        };
        add(items, 0);
        this.root.appendChild(this.menu);
        const W = window.innerWidth, H = window.innerHeight;
        setStyle(this.menu, "left", Math.round(clamp(event.clientX, MARGIN, W - this.menu.offsetWidth - MARGIN)) + "px");
        setStyle(this.menu, "top", Math.round(clamp(event.clientY, MARGIN, H - this.menu.offsetHeight - MARGIN)) + "px");
        this.watchOutside();
    }

    closeMenu() { if (this.menu) { this.menu.remove(); this.menu = null; } this.watchOutside(); }

    // ---- inline name editor -----------------------------------------------------------------------------
    // kind: "pin" (short name, up to 5; empty = automatic), "group" (rename, up to 8), "newgroup" (name a new group for pin `id`).
    editName(kind, id) {
        const pin = kind === "group" ? null : this.byId(id), group = kind === "group" ? this.groupById(id) : null;
        if (!pin && !group) return false;
        this.closePopups();
        const max = kind === "pin" ? SHORT_MAX : GROUP_MAX;
        const box = el("div", "pc-edit");
        box.setAttribute("role", "dialog");
        const title = kind === "pin" ? "Short name for " + labelText(pin) : kind === "group" ? "Rename group" : "New group with " + (pin.short || labelText(pin));
        const input = el("input", "pc-edit-input");
        input.type = "text";
        input.spellcheck = false;
        input.setAttribute("aria-label", title);
        input.value = kind === "pin" ? pin.short || "" : kind === "group" ? group.name : "";
        input.placeholder = kind === "pin" ? initials(pin.name) : kind === "group" ? group.name : "Group " + (this.groups.length + 1);
        const hint = kind === "pin" ? "Up to 5 · Enter saves · Esc cancels · empty = automatic" : "Up to 8 · Enter saves · Esc cancels";
        box.append(el("div", "pc-edit-title", title), input, el("div", "pc-edit-hint", hint));
        input.addEventListener("input", () => { const v = clip(input.value, max, true); if (v !== input.value) input.value = v; });
        input.addEventListener("keydown", ev => {
            ev.stopPropagation(); // the keys are ours: no Discord shortcuts, no "type anywhere"
            if (ev.key === "Enter") { ev.preventDefault(); const v = input.value; this.closeEditor(); this.saveName(kind, id, v); }
            else if (ev.key === "Escape") { ev.preventDefault(); this.closeEditor(); }
        });
        this.editor = box;
        this.editor.setAttribute("data-kind", kind);
        this.root.appendChild(box);
        this.place(box, this.anchorFor(kind === "group" ? "group" : "pin", id), "center");
        this.watchOutside();
        input.focus();
        input.select();
        // Discord may hand focus back to the message box as its context menu closes: take it once more
        this.later(() => { if (this.editor === box && document.activeElement !== input) { input.focus(); input.select(); } }, 60);
        return true;
    }

    saveName(kind, id, value) {
        if (kind === "newgroup") return this.newGroupWith(id, clip(value, GROUP_MAX) || "Group " + (this.groups.length + 1));
        return this.rename(kind === "group" ? "group" : "pin", id, value);
    }

    closeEditor() { if (this.editor) { this.editor.remove(); this.editor = null; } this.watchOutside(); }

    // ---- colour picker ----------------------------------------------------------------------------------
    // Preset swatches plus a custom colour input; a pin also gets "None". Applies on click; Esc / click outside closes.
    editColor(kind, id) {
        const pin = kind === "pin" ? this.byId(id) : null, group = kind === "group" ? this.groupById(id) : null;
        if (!pin && !group) return false;
        this.closePopups();
        const current = group ? group.color : pin.color || null;
        const box = el("div", "pc-colors");
        box.setAttribute("role", "dialog");
        box.setAttribute("data-kind", kind);
        box.appendChild(el("div", "pc-edit-title", group ? "Colour for " + group.name : "Colour for " + (pin.short || labelText(pin))));
        const row = el("div", "pc-swatches");
        const apply = color => this.recolor(kind, id, color);
        if (pin) {
            const none = el("button", "pc-swatch pc-swatch-none" + (current ? "" : " pc-current"));
            none.type = "button";
            none.setAttribute("aria-label", "No colour");
            none.setAttribute("data-color", "");
            none.addEventListener("click", () => { apply(null); this.closeColors(); });
            row.appendChild(none);
        }
        for (const [name, color] of SWATCHES) {
            const b = el("button", "pc-swatch" + (current === color ? " pc-current" : ""));
            b.type = "button";
            b.style.setProperty("--pc-color", color);
            b.setAttribute("aria-label", name);
            b.setAttribute("data-color", color);
            b.addEventListener("click", () => { apply(color); this.closeColors(); });
            row.appendChild(b);
        }
        const custom = el("label", "pc-swatch pc-custom" + (current && !SWATCHES.some(s => s[1] === current) ? " pc-current" : ""));
        custom.title = "Custom colour";
        const picker = el("input", "pc-picker");
        picker.type = "color";
        picker.value = current || "#4f9dff";
        picker.setAttribute("aria-label", "Custom colour");
        picker.addEventListener("input", () => apply(picker.value));
        picker.addEventListener("change", () => { apply(picker.value); this.closeColors(); });
        custom.appendChild(picker);
        row.appendChild(custom);
        box.appendChild(row);
        this.colors = box;
        this.root.appendChild(box);
        this.place(box, this.anchorFor(kind, id), "center");
        this.watchOutside();
        return true;
    }

    closeColors() { if (this.colors) { this.colors.remove(); this.colors = null; } this.watchOutside(); }

    popupOpen() { return !!(this.menu || this.editor || this.colors); }

    closePopups() { this.closeMenu(); this.closeEditor(); this.closeColors(); this.closeList(); this.hideCard(); }

    // ---- overflow list ----------------------------------------------------------------------------------
    listOpen() { return !!(this.list && this.list.classList.contains("pc-on")); }

    openList() {
        if (!this.root || !this.hiddenPins.length) return this.closeList();
        this.closeMenu(); this.closeEditor(); this.closeColors();
        this.hideCard();
        this.fillList();
        toggleClass(this.list, "pc-on", true);
        this.more.setAttribute("aria-expanded", "true");
        const b = this.more.getBoundingClientRect(), H = window.innerHeight;
        setStyle(this.list, "maxHeight", Math.max(80, Math.round(H - b.bottom - CARD_GAP - MARGIN)) + "px");
        this.place(this.list, b, "right");
        this.watchOutside();
    }

    closeList() {
        if (!this.list) return;
        toggleClass(this.list, "pc-on", false);
        if (this.more) this.more.setAttribute("aria-expanded", "false");
        this.watchOutside();
    }

    // Hidden pins by section: ungrouped first, then a headed section per group.
    fillList() {
        const hidden = new Set(this.hiddenPins);
        const secs = this.sections().map(sec => ({group: sec.group, pins: sec.pins.filter(p => hidden.has(p))})).filter(sec => sec.pins.length);
        const key = JSON.stringify(secs.map(sec => [sec.group, sec.pins.map(pin => [pin.id, labelText(pin), crumb(pin), this.info(pin), this.face(pin), this.colorOf(pin)])]));
        if (this.list.getAttribute("data-key") === key) return;
        this.list.setAttribute("data-key", key);
        this.list.textContent = "";
        for (const sec of secs) {
            if (sec.group) {
                const head = el("div", "pc-list-head");
                head.style.setProperty("--pc-color", sec.group.color);
                head.append(el("span", "pc-card-dot"), el("span", "pc-list-head-name", sec.group.name), el("span", "pc-list-head-count", String(this.pinsOf(sec.group).length)));
                head.setAttribute("data-pc-group", sec.group.id);
                this.list.appendChild(head);
            }
            for (const pin of sec.pins) {
                const s = this.info(pin), face = this.face(pin), color = this.colorOf(pin);
                const row = el("button", "pc-item" + (s.active ? " pc-active" : "") + (s.status === "missing" ? " pc-missing" : ""));
                row.type = "button";
                row.setAttribute("role", "menuitem");
                row.setAttribute("data-pc-id", pin.id);
                const dot = el("span", "pc-item-face");
                paintColor(dot, color);
                if (face.src) { const img = el("img", "pc-avatar"); img.alt = ""; img.src = face.src; dot.appendChild(img); } else dot.textContent = face.text;
                toggleClass(dot, "pc-pill", !!face.pill);
                const text = el("span", "pc-item-text");
                text.append(el("span", "pc-item-name", labelText(pin)), el("span", "pc-item-crumb", crumb(pin)));
                row.append(dot, text);
                if (s.mentions) row.appendChild(el("span", "pc-item-badge", s.mentions > 99 ? "99+" : String(s.mentions)));
                else if (s.unread) row.appendChild(el("span", "pc-item-dot"));
                this.list.appendChild(row);
            }
        }
    }

    listClick(event) {
        const row = event.target.closest && event.target.closest(".pc-item");
        if (row) this.open(row.getAttribute("data-pc-id"));
    }

    listContext(event) {
        const row = event.target.closest && event.target.closest(".pc-item, .pc-list-head");
        if (!row) return;
        event.preventDefault();
        event.stopPropagation();
        if (row.hasAttribute("data-pc-group")) this.groupMenu(event, row.getAttribute("data-pc-group"));
        else this.pinMenu(event, row.getAttribute("data-pc-id"));
    }

    // Outside clicks and Esc close our popups; the listeners exist only while one is open.
    watchOutside() {
        const on = !!(this.menu || this.editor || this.colors || this.listOpen());
        if (on === !!this.watchingOutside) return;
        this.watchingOutside = on;
        document[on ? "addEventListener" : "removeEventListener"]("mousedown", this.onDocDown, true);
        document[on ? "addEventListener" : "removeEventListener"]("keydown", this.onDocKey, true);
    }

    docDown(event) {
        const t = event.target instanceof Element ? event.target : null;
        const inside = node => !!(node && t && node.contains(t));
        if (this.menu && !inside(this.menu)) this.closeMenu();
        if (this.editor && !inside(this.editor)) this.closeEditor();
        if (this.colors && !inside(this.colors)) this.closeColors();
        if (this.listOpen() && !inside(this.list) && !inside(this.more)) this.closeList();
    }

    docKey(event) {
        if (event.key !== "Escape") return;
        if (this.menu) { this.closeMenu(); event.stopPropagation(); return; }
        if (this.editor) { this.closeEditor(); event.stopPropagation(); return; }
        if (this.colors) { this.closeColors(); event.stopPropagation(); return; }
        if (this.listOpen()) { this.closeList(); this.more.focus(); event.stopPropagation(); }
    }

    // ---- context menus on Discord's channels ------------------------------------------------------------
    patchMenus() {
        const CM = BdApi.ContextMenu;
        if (!CM || typeof CM.patch !== "function") return;
        const add = (tree, channel) => {
            if (!this.canPin(channel) || !tree || !tree.props) return;
            const pinned = this.isPinned(channel.id);
            const item = CM.buildItem({type: "text", id: MENU_ITEM_ID, label: pinned ? "Unpin from top bar" : "Pin to top bar", action: () => this.toggle(channel)});
            const group = BdApi.React.createElement(CM.Group, null, item);
            const children = tree.props.children;
            if (Array.isArray(children)) children.push(group);
            else tree.props.children = [children, group];
        };
        const fromProps = props => props.channel || (props.channelId && this.stores.ChannelStore.getChannel(props.channelId)) || null;
        const dmFor = props => {
            const channel = props.channel;
            if (channel && (channel.type === 1 || channel.type === 3)) return channel;
            const userId = props.user && props.user.id;
            const dmId = userId && typeof this.stores.ChannelStore.getDMFromUserId === "function" ? this.stores.ChannelStore.getDMFromUserId(userId) : null;
            return dmId ? this.stores.ChannelStore.getChannel(dmId) : null;
        };
        this.menuHandlers = {
            "channel-context": (tree, props) => add(tree, fromProps(props)),
            "thread-context": (tree, props) => add(tree, fromProps(props)),
            "gdm-context": (tree, props) => add(tree, fromProps(props)),
            "user-context": (tree, props) => add(tree, dmFor(props)),
        };
        for (const navId of Object.keys(this.menuHandlers)) {
            const handler = this.menuHandlers[navId];
            try {
                this.unpatches.push(CM.patch(navId, (tree, props) => {
                    try { handler(tree, props || {}); } catch (error) { console.error("[PinnedChannels] menu patch failed", error); }
                }));
            } catch (error) { console.error("[PinnedChannels] could not patch " + navId, error); }
        }
    }

    // ---- probing (live checks; also handy from the console) ---------------------------------------------
    // What the plugin sees of the header right now, with rects, so the DOM selectors can be checked.
    probe() {
        const brief = node => node ? node.tagName.toLowerCase() + "." + String(node.className && node.className.baseVal !== undefined ? node.className.baseVal : node.className).trim().split(/\s+/).join(".").slice(0, 120) : null;
        const candidates = Array.from(document.querySelectorAll(DOM.header.join(","))).map(header => ({
            el: brief(header), rect: rectOf(header.getBoundingClientRect()), excluded: !!header.closest(DOM.exclude),
            toolbar: (t => t ? {el: brief(t), rect: rectOf(t.getBoundingClientRect()), kids: t.children.length} : null)(firstMatch(header, DOM.toolbar)),
        }));
        this.found = null;
        const found = this.findHeader();
        return {
            window: {w: window.innerWidth, h: window.innerHeight}, candidates, chosen: found ? {header: brief(found.header), toolbar: brief(found.toolbar), covered: this.covered(found.header)} : null,
            limits: this.limits || null, row: this.rowOn() ? rectOf(this.row.getBoundingClientRect()) : null, items: this.items.length, pins: this.pins.length,
            stores: Object.fromEntries(Object.entries(this.stores).map(([k, v]) => [k, !!v])), nav: !!this.navFn(), iconUtils: !!this.iconUtils,
        };
    }

    // Counts only (no channel names): what is saved and what the row shows.
    summary() {
        const saved = BdApi.Data.load("PinnedChannels", "state") || {};
        return {
            version: VERSION,
            savedVersion: saved.version || 1, savedPins: Array.isArray(saved.pins) ? saved.pins.length : null, savedGroups: Array.isArray(saved.groups) ? saved.groups.length : null,
            pins: this.pins.length, groups: this.groups.length, withShort: this.pins.filter(p => p.short).length, withColor: this.pins.filter(p => p.color).length,
            shownItems: this.items.filter(it => this.shownEl(it.el)).length, hiddenPins: this.hiddenPins.length, rowOn: this.rowOn(),
            work: Object.assign({seconds: Math.round((Date.now() - this.stats.since) / 1000)}, this.stats, {since: undefined}),
        };
    }

    // Stacking contexts between the header and <html>, and the layers that must stay above the row.
    stack() {
        const brief = node => node.tagName.toLowerCase() + (node.id ? "#" + node.id : "") + "." + String(node.className && node.className.baseVal !== undefined ? node.className.baseVal : node.className).trim().split(/\s+/).join(".").slice(0, 90);
        const info = node => { const c = getComputedStyle(node); return {el: brief(node), pos: c.position, z: c.zIndex}; };
        const found = (this.found = null, this.findHeader());
        const chain = [];
        for (let node = found && found.header; node; node = node.parentElement) { const i = info(node); if (i.z !== "auto" || node === document.body) chain.push(i); }
        return {chain, layerContainers: Array.from(document.querySelectorAll(DOM.popoutLayer)).map(info), row: this.root && info(this.root)};
    }

    // Where the row is against the title, the toolbar, ChannelPanes' panes and the Usage/Health/Controls circles.
    measure() {
        const R = n => n ? rectOf(n.getBoundingClientRect()) : null;
        const hit = (a, b) => !!(a && b && a.x < b.r && b.x < a.r && a.y < b.b && b.y < a.b);
        this.found = null;
        this.layout();
        const row = this.rowOn() ? R(this.row) : null;
        const circles = [".up-root", ".hp-root", ".dc-root"].map(sel => ({sel, rect: R(document.querySelector(sel))}));
        const panes = Array.from(document.querySelectorAll(".cp-root .cp-pane")).map(R).filter(r => r && r.w > 0);
        const shown = this.items.filter(it => this.shownEl(it.el)).map(it => it.el).concat(this.shownEl(this.more) ? [this.more] : []);
        const topmost = row ? shown.every(n => { const r = n.getBoundingClientRect(), h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!h && n.contains(h); }) : null;
        const region = row ? (n => n ? getComputedStyle(n).webkitAppRegion || getComputedStyle(n).getPropertyValue("-webkit-app-region") : null)(this.row) : null;
        const caps = Array.from(this.caps.values()).filter(c => c.isConnected && !c.classList.contains("pc-off")).map(R);
        const tb = this.found ? R(this.found.toolbar) : null;
        const capsInBand = tb ? caps.every(c => c.y >= tb.y && c.b <= tb.b) : null;
        return {window: {w: window.innerWidth, h: window.innerHeight}, row, limits: this.limits || null, items: shown.map(R), caps, capsInBand, toolbar: tb, header: this.found ? R(this.found.header) : null,
            circles, circleOverlap: circles.some(c => hit(c.rect, row)), panes, paneOverlap: panes.some(p => hit(p, row)), topmost, region, rowZ: this.root && getComputedStyle(this.root).zIndex};
    }

    // ---- debug hook (DEBUG only) ------------------------------------------------------------------------
    // Every second reads $BD_PINS_DEBUG_DIR/cmd.json {id, steps: [[action, ...args], ...]}; a new id runs the named read-only actions
    // and writes the results to $BD_PINS_DEBUG_DIR/out.json. No eval, nothing that changes the saved pins.
    startDebug() {
        if (!DEBUG_DIR) return;
        const fs = require("fs");
        const read = () => { try { return JSON.parse(String(fs.readFileSync(DEBUG_DIR + "/cmd.json", "utf8"))); } catch (error) { return null; } };
        const first = read();
        this.lastCmd = first && first.id;
        this.debugTimer = setInterval(() => {
            const cmd = read();
            if (!cmd || !cmd.id || cmd.id === this.lastCmd || this.debugBusy) return;
            this.lastCmd = cmd.id;
            this.debugBusy = true;
            const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.min(Number(ms) || 0, 15000)));
            const actions = {
                wait: ms => sleep(ms).then(() => "waited"),
                probe: () => this.probe(),
                summary: () => this.summary(),
                measure: () => this.measure(),
                stack: () => this.stack(),
            };
            (async () => {
                const results = [];
                for (const step of cmd.steps || []) {
                    const [name, ...args] = Array.isArray(step) ? step : [step];
                    if (!Object.prototype.hasOwnProperty.call(actions, name)) { results.push({step: name, error: "unknown action"}); continue; }
                    try { results.push({step: name, result: await actions[name](...args)}); } catch (error) { results.push({step: name, error: String((error && error.stack) || error).slice(0, 600)}); }
                }
                return results;
            })().then(results => {
                this.debugBusy = false;
                try { fs.writeFileSync(DEBUG_DIR + "/out.tmp", JSON.stringify({id: cmd.id, at: new Date().toISOString(), results}, null, 1)); fs.renameSync(DEBUG_DIR + "/out.tmp", DEBUG_DIR + "/out.json"); } catch (error) { /* dir gone */ }
            });
        }, 1000);
    }
};

// ---- pure helpers -----------------------------------------------------------------------------------------

// x of each of the first k items, the capsules around grouped runs, and the total width. meta: [{w, gid, chip}] in row
// order (ungrouped pins first; each group = its label (chip) then its pins).
function planRow(meta, k) {
    const xs = [], caps = [];
    let x = 0, cap = null;
    let lastChip = false;
    const close = () => { if (cap) { x += lastChip ? CAP_PAD_R_LABEL : CAP_PAD_R; cap.right = x; caps.push(cap); cap = null; } };
    for (let i = 0; i < k; i++) {
        const m = meta[i], prev = i ? meta[i - 1] : null;
        if (m.chip) { close(); if (i) x += CAP_GAP; cap = {gid: m.gid, left: x}; x += CAP_PAD_L; }
        else if (m.gid) x += prev && prev.chip ? CHIP_GAP : CAP_INNER;
        else if (cap) { close(); x += CAP_GAP; }
        else if (i) x += GAP;
        xs.push(x);
        x += m.w;
        lastChip = m.chip;
    }
    close();
    return {xs, caps, width: x, endsInCap: !!(k && meta[k - 1].gid)};
}

// How many items fit in `avail` px from the left: all of them, or as many as fit next to a "+N" bubble of width moreW.
function fitRow(meta, avail, moreW) {
    const n = meta.length;
    if (planRow(meta, n).width <= avail + 0.5) return n;
    for (let k = n - 1; k > 0; k--) {
        const p = planRow(meta, k);
        if (p.width + (p.endsInCap ? CAP_GAP : GAP) + moreW <= avail + 0.5) return k;
    }
    return 0;
}

// Right edge of what is drawn on the title side of the header: the rightmost visible text glyph, icon or image
// outside the toolbar, clipped by any overflow-hidden ancestor (a truncated title ends at its ellipsis).
function contentRight(header, toolbar, box) {
    let right = box.left;
    const range = document.createRange();
    const clipRight = node => {
        let r = Infinity;
        for (let p = node; p && p !== header; p = p.parentElement) {
            if (getComputedStyle(p).overflowX !== "visible") r = Math.min(r, p.getBoundingClientRect().right);
        }
        return r;
    };
    const take = (rect, node) => {
        if (rect.width < 2 || rect.height < 2 || rect.bottom <= box.top || rect.top >= box.bottom || rect.left >= box.right) return;
        right = Math.max(right, Math.min(rect.right, clipRight(node)));
    };
    const walker = document.createTreeWalker(header, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: node => {
            if (node === toolbar) return NodeFilter.FILTER_REJECT;
            if (node.nodeType === 3) return /\S/.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
            const tag = node.tagName;
            if (tag === "svg" || tag === "IMG" || tag === "CANVAS" || tag === "VIDEO") return NodeFilter.FILTER_ACCEPT;
            return NodeFilter.FILTER_SKIP;
        },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.nodeType === 3) {
            range.selectNodeContents(node);
            for (const rect of range.getClientRects()) take(rect, node.parentElement);
        } else {
            if (getComputedStyle(node).visibility === "hidden") continue;
            take(node.getBoundingClientRect(), node.parentElement);
        }
    }
    return right;
}

// Left edge of the toolbar's first visible button (the toolbar box itself may stretch).
function toolbarLeft(toolbar) {
    let left = Infinity;
    for (const kid of toolbar.children) {
        const r = kid.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) left = Math.min(left, r.left);
    }
    return left === Infinity ? toolbar.getBoundingClientRect().left : left;
}

function usable(header) {
    const r = header.getBoundingClientRect();
    return r.width > 120 && r.height >= 24 && r.height <= 120 && r.bottom > 0 && r.top < window.innerHeight;
}

// Layout width (border box), unaffected by transforms such as the pop-in scale.
function boxWidth(node) { const w = parseFloat(getComputedStyle(node).width); return Number.isFinite(w) ? w : node.offsetWidth; }

function visible(node) { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0; }

function firstMatch(root, selectors) {
    for (const sel of selectors) { const node = root.querySelector(sel); if (node) return node; }
    return null;
}

// At most `max` characters (counted as code points), trimmed unless `keepSpaces` (while typing).
function clip(value, max, keepSpaces) {
    const s = typeof value === "string" ? (keepSpaces ? value : value.trim()) : "";
    return Array.from(s).slice(0, max).join("");
}

function validColor(value) { return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null; }

function paintColor(node, color) {
    const want = color || "";
    if (node.style.getPropertyValue("--pc-color") !== want) { if (want) node.style.setProperty("--pc-color", want); else node.style.removeProperty("--pc-color"); }
    toggleClass(node, "pc-colored", !!color);
}

function initials(name) {
    const raw = String(name || "").trim();
    const words = raw.split(/[\s\-_.·|/:,]+/).map(w => Array.from(w).filter(ch => /[\p{L}\p{N}]/u.test(ch)).join("")).filter(Boolean);
    if (!words.length) return Array.from(raw)[0] || "?";
    if (words.length === 1) { const c = Array.from(words[0]); return c[0].toUpperCase() + (c[1] || "").toLowerCase(); }
    return (Array.from(words[0])[0] + Array.from(words[1])[0]).toUpperCase();
}

function userName(user) { return user.globalName || user.global_name || user.username || "Unknown"; }

function labelText(pin) {
    if (pin.type === 1 || pin.type === 3) return pin.name;
    if (THREAD_TYPES.has(pin.type) || pin.type === 15 || pin.type === 16) return pin.name;
    return "#" + pin.name;
}

// Short name used in toasts.
function label(pin) { return labelText(pin) || "that channel"; }

// "server › channel › thread" context line.
function crumb(pin) {
    if (pin.type === 1) return "Direct message";
    if (pin.type === 3) return "Group DM";
    const parts = [pin.guildName || "Server"];
    if (THREAD_TYPES.has(pin.type)) parts.push(pin.parentName ? "#" + pin.parentName : "channel");
    parts.push(THREAD_TYPES.has(pin.type) ? pin.name : "#" + pin.name);
    return parts.join(" › ");
}

function statusKind(s) { return s.status === "missing" ? "missing" : s.mentions ? "mention" : s.unread ? "unread" : s.active ? "active" : "none"; }

function statusText(s) {
    if (s.status === "missing") return "Not loaded: may be archived, deleted or out of reach";
    const parts = [];
    if (s.mentions) parts.push(s.mentions + " mention" + (s.mentions === 1 ? "" : "s"));
    else if (s.unread) parts.push("Unread messages");
    if (s.active) parts.push("open now");
    if (s.muted && !s.mentions) parts.push("muted");
    return parts.join(" · ");
}

// Unread dot or mention badge on an item's top-right edge.
function setMark(node, s) {
    let mark = node.querySelector(".pc-mark");
    const want = s.mentions > 0 ? "pc-mark pc-badge" : s.unread ? "pc-mark pc-dot" : null;
    if (!want) { if (mark) mark.remove(); return; }
    if (!mark) { mark = el("span", want); mark.setAttribute("aria-hidden", "true"); node.appendChild(mark); }
    if (mark.className !== want) mark.className = want;
    const text = s.mentions > 0 ? (s.mentions > 99 ? "99+" : String(s.mentions)) : "";
    if (mark.textContent !== text) mark.textContent = text;
}

function px(v) { return (Math.round(v * 100) / 100) + "px"; }
function rectOf(r) { return {x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right), b: Math.round(r.bottom)}; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function setStyle(node, prop, value) { if (node.style[prop] !== value) node.style[prop] = value; }
function toggleClass(node, cls, on) { if (node.classList.contains(cls) !== on) node.classList.toggle(cls, on); }
function toast(text, type) { try { BdApi.UI.showToast(text, {type: type || "info"}); } catch (error) { /* no toast API */ } }

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
}

const CSS = `
/* Every rule is scoped under .pc-root. Same glass, ring and type as the Usage/Health circles (.up-orb / .hp-orb),
   at 26 px so the row sits inside the 48 px channel header. A colour (group or pin) tints the ring and the glass;
   the active channel gets an accent halo outside the ring, so colour and "open now" never look alike. */
.pc-root { position: fixed; left: 0; top: 0; width: 0; height: 0; overflow: visible;
  --pc-text: #ecf0f3; --pc-text-2: #b3bcc5; --pc-text-3: #838e99; --pc-line: rgba(255, 255, 255, 0.075);
  --pc-accent: var(--main-color, #2a9d8f); --pc-accent-hi: color-mix(in srgb, var(--pc-accent) 72%, white); --pc-red: #f2565c;
  --pc-font: var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  color: var(--pc-text); -webkit-font-smoothing: antialiased; font: 12px/1.35 var(--pc-font); }
.pc-root *, .pc-root *::before, .pc-root *::after { box-sizing: border-box; }
.pc-root button { all: unset; box-sizing: border-box; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.pc-root .pc-row { position: fixed; display: block; visibility: hidden; pointer-events: none; height: ${CAP_H}px;
  user-select: none; -webkit-app-region: no-drag; }
.pc-root .pc-row.pc-on { visibility: visible; pointer-events: auto; }
/* items are placed by layout() (right offsets in px); capsules are backdrops in .pc-caps behind them */
.pc-root .pc-row > .pc-bubble, .pc-root .pc-row > .pc-chip { position: absolute; top: ${(CAP_H - SIZE) / 2}px; z-index: 1; }
.pc-root .pc-row > .pc-bubble.pc-in-cap, .pc-root .pc-row > .pc-chip { top: ${(CAP_H - SEG_H) / 2}px; }
.pc-root .pc-caps { position: absolute; inset: 0; z-index: 0; pointer-events: none; }

/* a pin. Read: dim, medium text. Unread: white, bold (+ dot). Mentions: red count badge. Open: a filled pill. */
.pc-root .pc-bubble { position: relative; flex: none; height: ${SIZE}px; min-width: ${SIZE}px; width: ${SIZE}px; padding: 0; border-radius: ${SIZE / 2}px;
  display: inline-flex; align-items: center; justify-content: center; --pc-read: #a9b2bb; color: var(--pc-read);
  font: 500 12px/1 var(--pc-font); letter-spacing: 0;
  background: linear-gradient(180deg, rgba(24, 30, 36, 0.84), rgba(13, 16, 20, 0.84));
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.04), 0 4px 12px -6px rgba(0, 0, 0, 0.75);
  transition: right 170ms cubic-bezier(.2, .7, .2, 1), background-color 140ms ease, color 140ms ease, box-shadow 140ms ease, opacity 140ms ease;
  animation: pc-in 160ms ease-out; }
.pc-root .pc-bubble.pc-pill { width: auto; padding: 0 7px; }
.pc-root .pc-bubble.pc-off, .pc-root .pc-chip.pc-off { display: none; }
.pc-root .pc-bubble:hover { color: #e8edf1; background: linear-gradient(180deg, rgba(40, 48, 56, 0.9), rgba(24, 29, 35, 0.9)); }
.pc-root .pc-bubble:focus-visible, .pc-root .pc-chip:focus-visible { outline: 2px solid rgba(255, 255, 255, 0.7); outline-offset: 2px; }
.pc-root .pc-bubble.pc-unread { color: #fff; font-weight: 700; }
.pc-root .pc-bubble.pc-active { color: #fff; background: linear-gradient(180deg, rgba(255, 255, 255, 0.2), rgba(255, 255, 255, 0.12));
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.1), 0 4px 12px -6px rgba(0, 0, 0, 0.75); }
/* an ungrouped pin with its own colour: tinted text and edge; open = filled in the colour */
.pc-root .pc-bubble.pc-colored { --pc-read: color-mix(in srgb, var(--pc-color) 50%, #a9b2bb);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pc-color) 42%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.04), 0 4px 12px -6px rgba(0, 0, 0, 0.75); }
.pc-root .pc-bubble.pc-colored.pc-active { background: linear-gradient(180deg, color-mix(in srgb, var(--pc-color) 40%, rgba(20, 26, 32, 0.9)), color-mix(in srgb, var(--pc-color) 30%, rgba(14, 18, 23, 0.9)));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pc-color) 60%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.1), 0 4px 12px -6px rgba(0, 0, 0, 0.75); }
/* inside a capsule: a flat segment, no outline of its own; text tinted by the group; open = filled in the group colour */
.pc-root .pc-bubble.pc-in-cap { height: ${SEG_H}px; min-width: ${SEG_H}px; width: ${SEG_H}px; border-radius: ${SEG_H / 2}px; background: transparent; box-shadow: none; animation: none;
  --pc-read: color-mix(in srgb, var(--pc-color, #94a3b8) 25%, #a9b2bb); }
.pc-root .pc-bubble.pc-in-cap.pc-pill { width: auto; padding: 0 6px; }
.pc-root .pc-bubble.pc-in-cap:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
.pc-root .pc-bubble.pc-in-cap.pc-active { color: #fff; background: color-mix(in srgb, var(--pc-color, #94a3b8) 38%, rgba(16, 20, 25, 0.55));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1), 0 1px 4px -1px rgba(0, 0, 0, 0.5); }
.pc-root .pc-bubble.pc-missing { opacity: 0.45; }
.pc-root .pc-bubble.pc-missing:hover { opacity: 0.8; }
.pc-root .pc-face { pointer-events: none; }
.pc-root .pc-initials { line-height: 1; white-space: nowrap; }
.pc-root .pc-initials.pc-long { font-size: 9.5px; letter-spacing: -0.02em; }
.pc-root .pc-avatar { display: block; width: 100%; height: 100%; border-radius: 50%; object-fit: cover; }
.pc-root .pc-more { --pc-read: #8b95a0; }
.pc-root .pc-more[aria-expanded="true"] { color: #fff; background: linear-gradient(180deg, rgba(255, 255, 255, 0.16), rgba(255, 255, 255, 0.1)); }
/* unread = small white dot; mention = red count badge (shape and text differ, not only colour) */
.pc-root .pc-mark { position: absolute; pointer-events: none; }
.pc-root .pc-dot { top: -1px; right: -1px; width: 7px; height: 7px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 2px rgba(10, 13, 17, 0.95); }
.pc-root .pc-in-cap .pc-dot { top: -2px; right: -1px; }
.pc-root .pc-badge { top: -5px; right: -6px; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 8px; background: var(--pc-red); color: #fff;
  font: 700 9.5px/15px var(--pc-font); letter-spacing: 0; text-align: center; box-shadow: 0 0 0 2px rgba(10, 13, 17, 0.95); }
.pc-root .pc-in-cap .pc-badge { top: -8px; right: -5px; }
/* group capsule: the group's one outline: a faint tint of its colour, a thin rim of it. Never clips: dots and badges draw over it. */
.pc-root .pc-cap { position: absolute; top: 0; height: ${CAP_H}px; border-radius: ${CAP_H / 2}px; pointer-events: none;
  background: linear-gradient(180deg, color-mix(in srgb, var(--pc-color, #94a3b8) 12%, rgba(20, 25, 31, 0.86)), color-mix(in srgb, var(--pc-color, #94a3b8) 6%, rgba(12, 15, 19, 0.86)));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pc-color, #94a3b8) 38%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.04), 0 4px 12px -6px rgba(0, 0, 0, 0.75);
  transition: right 170ms cubic-bezier(.2, .7, .2, 1), width 170ms cubic-bezier(.2, .7, .2, 1), box-shadow 140ms ease, background-color 140ms ease; animation: pc-in 160ms ease-out; }
.pc-root .pc-cap.pc-off { display: none; }
.pc-root .pc-cap.pc-active { background: linear-gradient(180deg, color-mix(in srgb, var(--pc-color, #94a3b8) 30%, rgba(20, 25, 31, 0.88)), color-mix(in srgb, var(--pc-color, #94a3b8) 22%, rgba(12, 15, 19, 0.88)));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pc-color, #94a3b8) 62%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.07), 0 4px 12px -6px rgba(0, 0, 0, 0.75); }
.pc-root .pc-cap.pc-drop-target { box-shadow: inset 0 0 0 1.5px var(--pc-color, #94a3b8), 0 0 0 2px color-mix(in srgb, var(--pc-color, #94a3b8) 30%, transparent), 0 4px 12px -6px rgba(0, 0, 0, 0.75); }
/* the capsule's label: quieter than the pins (small, spaced capitals in the group colour) with a chevron: ‹ folds, › unfolds */
.pc-root .pc-chip { flex: none; height: ${SEG_H}px; padding: 0 5px 0 5px; display: inline-flex; align-items: center; gap: 5px; border-radius: ${SEG_H / 2}px;
  color: color-mix(in srgb, var(--pc-color, #94a3b8) 72%, #a3acb5); font: 700 10px/1 var(--pc-font); letter-spacing: 0.05em; text-transform: uppercase; white-space: nowrap;
  transition: right 170ms cubic-bezier(.2, .7, .2, 1), color 140ms ease, background-color 140ms ease; }
.pc-root .pc-chip::after { content: ""; flex: none; width: 4px; height: 4px; margin: 0 0 0 0; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
  transform: rotate(135deg); opacity: 0.55; transition: transform 170ms ease, opacity 140ms ease; }
.pc-root .pc-chip.pc-collapsed { padding-right: 4px; gap: 4px; } /* the count pill says "collapsed"; no chevron */
.pc-root .pc-chip.pc-collapsed::after { display: none; }
.pc-root .pc-chip:hover { color: color-mix(in srgb, var(--pc-color, #94a3b8) 75%, white); background: color-mix(in srgb, var(--pc-color, #94a3b8) 14%, transparent); }
.pc-root .pc-chip:hover::after { opacity: 1; }
.pc-root .pc-chip-count { display: none; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 8px; text-align: center; font-size: 9.5px; letter-spacing: 0; line-height: 15px;
  color: color-mix(in srgb, var(--pc-color, #94a3b8) 45%, white); background: color-mix(in srgb, var(--pc-color, #94a3b8) 24%, rgba(0, 0, 0, 0.3)); }
.pc-root .pc-chip.pc-collapsed .pc-chip-count { display: inline-block; }
.pc-root .pc-chip.pc-unread .pc-chip-count { color: #fff; background: color-mix(in srgb, var(--pc-color, #94a3b8) 45%, rgba(0, 0, 0, 0.3)); }
.pc-root .pc-chip.pc-active, .pc-root .pc-chip.pc-unread { color: color-mix(in srgb, var(--pc-color, #94a3b8) 75%, white); }
.pc-root .pc-chip .pc-badge { top: -8px; right: -6px; }
.pc-root .pc-chip .pc-dot { top: -2px; right: -2px; }
/* dragging: the held item lifts; a whole capsule moves with its label; a neutral line shows the drop spot */
.pc-root .pc-row.pc-dragging .pc-bubble, .pc-root .pc-row.pc-dragging .pc-chip { cursor: grabbing; }
.pc-root .pc-row.pc-dragging .pc-moving { transition: none; }
.pc-root .pc-row.pc-dragging .pc-bubble.pc-lifted { transition: none; z-index: 2; color: #fff; background: linear-gradient(180deg, rgba(48, 57, 66, 0.96), rgba(30, 36, 43, 0.96));
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.25), 0 8px 18px -6px rgba(0, 0, 0, 0.85); }
.pc-root .pc-row.pc-dragging .pc-chip.pc-lifted { z-index: 2; transition: none; }
.pc-root .pc-row.pc-dragging .pc-cap.pc-lifted { transition: none; box-shadow: inset 0 0 0 1px var(--pc-color, #94a3b8), 0 10px 22px -8px rgba(0, 0, 0, 0.85); }
.pc-root .pc-drop { position: fixed; display: none; width: 2px; height: ${SEG_H}px; border-radius: 1px; background: rgba(255, 255, 255, 0.85); pointer-events: none;
  box-shadow: 0 0 6px rgba(255, 255, 255, 0.35); }
.pc-root .pc-drop.pc-on { display: block; }
@keyframes pc-in { from { opacity: 0; transform: scale(0.7); } }

/* popups: hover card (never takes the pointer), "+N" list, name editor, colour picker */
.pc-root .pc-card, .pc-root .pc-list, .pc-root .pc-edit, .pc-root .pc-colors {
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.97), rgba(10, 13, 17, 0.97)); border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 10px;
  box-shadow: 0 14px 36px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05); -webkit-app-region: no-drag; }
.pc-root .pc-card { position: fixed; left: 0; top: 0; display: flex; flex-direction: column; gap: 2px; width: max-content; max-width: min(340px, calc(100vw - 16px));
  padding: 7px 11px 8px; pointer-events: none; visibility: hidden; opacity: 0; transform: translateY(-4px);
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s linear 120ms; }
.pc-root .pc-card.pc-on { visibility: visible; opacity: 1; transform: none; transition: opacity 120ms ease, transform 120ms ease, visibility 0s; }
.pc-root .pc-card-name { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 700; color: var(--pc-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pc-root .pc-card-crumb { font-size: 11.5px; color: var(--pc-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pc-root .pc-card-group { display: flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 600; color: var(--pc-text-2); }
.pc-root .pc-card-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--pc-color, #94a3b8); }
.pc-root .pc-card-status { font-size: 11px; font-weight: 600; color: var(--pc-text-2); }
.pc-root .pc-st-mention { color: #f78a8e; }
.pc-root .pc-st-unread { color: var(--pc-text); }
.pc-root .pc-st-active { color: var(--pc-accent-hi); }
.pc-root .pc-st-missing { color: #f7cb7c; }
.pc-root .pc-card-hint { margin-top: 3px; padding-top: 4px; border-top: 1px solid var(--pc-line); font-size: 10.5px; color: var(--pc-text-3); }

.pc-root .pc-list { position: fixed; left: 0; top: 0; display: none; flex-direction: column; gap: 1px; width: 270px; padding: 4px; overflow-y: auto; }
.pc-root .pc-list.pc-on { display: flex; }
.pc-root .pc-list-head { display: flex; align-items: center; gap: 7px; padding: 6px 8px 3px; font-size: 10.5px; font-weight: 700; letter-spacing: 0.03em;
  color: color-mix(in srgb, var(--pc-color) 62%, white); }
.pc-root .pc-list-head:not(:first-child) { margin-top: 3px; border-top: 1px solid var(--pc-line); padding-top: 8px; }
.pc-root .pc-list-head-count { margin-left: auto; color: var(--pc-text-3); font-weight: 600; }
.pc-root .pc-item { display: flex; align-items: center; gap: 9px; padding: 5px 8px 5px 6px; border-radius: 7px; min-width: 0; }
.pc-root .pc-item:hover, .pc-root .pc-item:focus-visible { background: rgba(255, 255, 255, 0.07); }
.pc-root .pc-item.pc-active .pc-item-face { box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.3); background: rgba(255, 255, 255, 0.16); color: #fff; }
.pc-root .pc-item.pc-missing { opacity: 0.5; }
.pc-root .pc-item-face { flex: none; min-width: 24px; height: 24px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; overflow: hidden;
  font-size: 10px; font-weight: 700; color: var(--pc-text-2); background: rgba(255, 255, 255, 0.06); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12); }
.pc-root .pc-item-face.pc-pill { padding: 0 6px; }
.pc-root .pc-item-face.pc-colored { color: color-mix(in srgb, var(--pc-color) 40%, white); background: color-mix(in srgb, var(--pc-color) 16%, rgba(12, 16, 20, 0.9));
  box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--pc-color) 85%, transparent); }
.pc-root .pc-item-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
.pc-root .pc-item-name { font-size: 12.5px; font-weight: 600; color: var(--pc-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pc-root .pc-item-crumb { font-size: 10.5px; color: var(--pc-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pc-root .pc-item-badge { flex: none; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px; background: var(--pc-red); color: #fff; font-size: 10px; font-weight: 700; line-height: 16px; text-align: center; }
.pc-root .pc-item-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: #f2f3f5; }

.pc-root .pc-edit, .pc-root .pc-colors { position: fixed; left: 0; top: 0; display: flex; flex-direction: column; gap: 6px; padding: 8px 10px 9px; }
.pc-root .pc-edit-title { font-size: 11px; font-weight: 600; color: var(--pc-text-2); max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pc-root .pc-edit-input { all: unset; box-sizing: border-box; width: 150px; height: 28px; padding: 0 9px; border-radius: 7px; user-select: text; cursor: text;
  background: rgba(0, 0, 0, 0.38); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14); color: var(--pc-text); font: 700 13px/28px var(--pc-font); letter-spacing: 0.04em; }
.pc-root .pc-edit-input:focus { box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, 0.55); }
.pc-root .pc-edit-input::placeholder { color: var(--pc-text-3); font-weight: 600; }
.pc-root .pc-edit-hint { font-size: 10.5px; color: var(--pc-text-3); }
.pc-root .pc-swatches { display: flex; align-items: center; gap: 7px; }
.pc-root .pc-swatch { position: relative; flex: none; width: 20px; height: 20px; border-radius: 50%; background: var(--pc-color); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.25); }
.pc-root .pc-swatch:hover { box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.5), 0 0 0 2px rgba(255, 255, 255, 0.18); }
.pc-root .pc-swatch.pc-current { box-shadow: 0 0 0 2px #0b0f13, 0 0 0 3.5px #fff; }
.pc-root .pc-swatch:focus-visible { outline: 2px solid var(--pc-accent-hi); outline-offset: 2px; }
.pc-root .pc-swatch-none { background: transparent; box-shadow: inset 0 0 0 1.5px var(--pc-text-3); }
.pc-root .pc-swatch-none::after { content: ""; position: absolute; left: 3px; right: 3px; top: 9px; height: 1.5px; background: var(--pc-text-3); transform: rotate(-45deg); }
.pc-root .pc-custom { overflow: hidden; cursor: pointer; background: conic-gradient(#f2565c, #f3b23e, #3fcf8e, #2dd4bf, #4f9dff, #a78bfa, #f472b6, #f2565c); }
.pc-root .pc-picker { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; border: 0; padding: 0; }

/* fallback menu (only without BetterDiscord's menu API) */
.pc-root .pc-menu { position: fixed; display: flex; flex-direction: column; min-width: 170px; padding: 4px; border-radius: 8px;
  background: #111518; border: 1px solid rgba(255, 255, 255, 0.09); box-shadow: 0 10px 28px -8px rgba(0, 0, 0, 0.8); }
.pc-root .pc-menu-item { padding: 6px 8px; border-radius: 4px; font-size: 13px; color: var(--pc-text-2); white-space: pre; }
.pc-root .pc-menu-item:hover { background: rgba(255, 255, 255, 0.08); color: var(--pc-text); }
.pc-root .pc-menu-item[aria-disabled="true"] { opacity: 0.45; cursor: default; }
.pc-root .pc-menu-item.pc-menu-sub { padding-left: 18px; }
.pc-root .pc-menu-item.pc-danger { color: #f78a8e; }
.pc-root .pc-menu-head { padding: 6px 8px 2px; font-size: 11px; font-weight: 700; color: var(--pc-text-3); }
.pc-root .pc-menu-sep { height: 1px; margin: 4px 6px; background: var(--pc-line); }
@media (prefers-reduced-motion: reduce) { .pc-root *, .pc-root *::before, .pc-root *::after { transition: none !important; animation: none !important; } }
`;
