/**
 * @name AgentsPanel
 * @author CCDM
 * @version 1.5.3
 * @description Floating "Agents" inbox panel (Problems, New reply, Working, Your turn (seen), Older), channel-header bar with "Where was I" thread memory card (goal, per-thread notes, last asked/answer, grouped links, media shelf), status dots on thread rows / pins / panes, finished-turn alerts, and main-chat command bar with CCDM "/" command builder from local CCDM state. Reads a local JSON file; makes no network requests beyond Discord's own user-triggered message fetch.
 */

const POLL_MS = 5000;          // single shared timer; paused while document.hidden
const STALE_MS = 150000;       // generated_at older than 150 s -> stale marker (>100 s slack above 45 s heartbeat)
const OLDER_MS = 3 * 86400000; // your-turn and failed threads older than 3 days move to "Older"
const SELF_CHECK_MS = 60000;   // once-a-minute self-check for sidebar channel-list dots
const TOAST_MS = 6500;         // auto-dismiss finished-turn alert toast
const HOVER_THROTTLE_MS = 40;  // throttle delegated sidebar hover checks
const WHERE_THROTTLE_MS = 500; // throttle MessageStore recomputes while "Where was I" card is open
const WHERE_MAX_FETCH = 500;   // cap user-triggered "Load older" paging at 500 messages
const WHERE_MAX_LINKS = 200;   // render cap for links shelf (with "Show more")
const WHERE_MAX_MEDIA = 60;    // render cap for media thumbnails (with "Show more")
const WHERE_NOTE_MAX = 200;    // max length for per-thread note
const DOTS_BASE_STYLE_ID = "ccdm-dots-base";
const DOTS_STYLE_ID = "ccdm-dots";
const CTX_AMBER = 70;          // context % amber threshold
const CTX_RED = 85;            // context % red threshold
const MARGIN = 8;              // keep this many px between panel and window edge
const MIN_W = 280, MIN_H = 180;
const DEFAULT_W = 360;
const DEFAULT_RIGHT = 24, DEFAULT_Y = 80;
const CARD_GAP = 8;
const DOCK_SIZE = 32;
const DOCK_GAP = 8;
const DEFAULT_DOCK = {x: 176, y: 41};
const BAR_X = 180, BAR_STEP = 30, BAR_Y = 4;
const READ_THROTTLE_MS = 120;  // coalesce bursty ReadStateStore events
const COMPACT_WORKING_PHRASE = "queue compact using tmux send keys";

// Default collapsed state per group: Problems, New reply, Working open; Your turn (read) and Older collapsed.
const DEFAULT_FOLDS = {problems: false, newReply: false, working: false, read: true, older: true};

// Default command-bar chips.
const DEFAULT_CHIPS = [
    {id: "d1", label: "update?", text: "update?", clicks: 0},
    {id: "d2", label: "next?", text: "next?", clicks: 0},
    {id: "d3", label: "tldr?", text: "tldr?", clicks: 0},
    {id: "d4", label: "explain in simple words", text: "explain in simple words", clicks: 0},
    {id: "d5", label: "git status", text: "git status", clicks: 0},
    {id: "d6", label: "anything uncommitted?", text: "anything uncommitted?", clicks: 0},
    {id: "d7", label: "local cleanup?", text: "local cleanup?", clicks: 0},
    {id: "d8", label: "pr links?", text: "pr links?", clicks: 0},
    {id: "d9", label: "get it reviewed by opus sub agents", text: "get it reviewed by opus sub agents", clicks: 0},
    {id: "d10", label: "compact", text: null, smart: "compact", clicks: 0},
    {id: "d11", label: "/pause", text: "/pause", clicks: 0},
    {id: "d12", label: "/unpause", text: "/unpause", clicks: 0},
    {id: "d13", label: "show model", text: "/model", clicks: 0},
];

// Rename-safe selectors matching PinnedChannels so we find the same main chat header and app layers.
const DOM = {
    header: ['section[class*="title_"]', 'div[class*="upperContainer_"]'],
    children: ['div[class*="children_"]'],
    toolbar: ['[class*="toolbar_"]'],
    exclude: '.cp-root, .pc-root, [class*="threadSidebar_"], [class*="chatLayerWrapper_"]',
    layer: '[class*="layer_"]',
    layers: '[class*="layers_"]',
    layerContainer: '[class*="layerContainer"]',
};

module.exports = class AgentsPanel {
    constructor() {
        this.fs = require("fs");
        this.path = require("path");
        this.dataFile = this.path.join(BdApi.Plugins.folder, "..", "agents-panel", "state.json");
        this.root = null;
        this.strip = null;
        this.timer = 0;
        this.timers = new Set();
        this.raf = 0;
        this.storeRaf = 0;
        this.coveredRaf = 0;
        this.coveredChecks = 0;
        this.readTimer = 0;
        this.readAt = 0;
        this.saveTimer = 0;
        this.noteSaveTimer = 0;
        this.whereTimer = 0;
        this.whereAt = 0;
        this.whereEl = null;
        this.whereChannelId = null;
        this.whereKey = null;
        this.whereLinkSearch = "";
        this.whereLinkCap = WHERE_MAX_LINKS;
        this.whereMediaCap = WHERE_MAX_MEDIA;
        this.whereLoading = false;
        this.whereEnd = false;
        this.whereComputes = 0;
        this.whereSnapshot = null;
        this.whereCache = null;
        this.whereMediaNodes = new Map();
        this.fetchMsgsFn = null;
        this.data = null;
        this.conversations = [];
        this.byId = new Map();
        this.fileSig = null;       // mtimeMs:size, skip reading when unchanged
        this.error = null;         // "missing" | "invalid" | null
        this.filterText = "";
        this.subscribers = new Set();
        this.stores = {};
        this.listeners = [];
        this.nav = null;
        this.navSource = null;
        this.dockHeader = null;
        this.dockObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.schedulePlace()) : null;
        this.barObserver = null;
        this.layerObserver = null;
        this.observedLayers = new Set();
        this.stripKey = null;
        this.stripWrites = 0;
        this.panelKey = null;
        this.panelRenders = 0;
        this.panelBuilt = false;
        this.expandedShell = null;
        this.cmdBar = null;
        this.cmdBarKey = null;
        this.cmdBarWrites = 0;
        this.builderEl = null;
        this.builderTab = "change";
        this.builderDraft = null;
        this.builderDrafts = new Map();
        this.chipMenuEl = null;
        this.chipEditorEl = null;
        this.dotsBaseStyleEl = null;
        this.dotsStyleEl = null;
        this.dotsCssKey = null;
        this.dotsWrites = 0;
        this.dotsWarning = null;
        this.visibleThreadParents = new Set();
        this.lastSelfCheck = 0;
        this.navEl = null;
        this.navCard = null;
        this.navHoverId = null;
        this.navHoverAt = 0;
        this.toastBox = null;
        this.prevStatuses = new Map();
        this.prevUnread = new Set();
        this.lastJumpTargetId = null;
        this.lastJumpAt = 0;
        this.scrollScanCancel = null;
        this.statusesInitialized = false;
        this.wasHidden = false;
        this.hiddenFinished = [];

        const saved = BdApi.Data.load("AgentsPanel", "state") || {};
        this.state = Object.assign({
            x: null, y: DEFAULT_Y, right: DEFAULT_RIGHT, w: null, h: null,
            collapsed: true,
            mode: "float",
            folds: {},
            snoozed: {},
            seenAt: {},
            showStrip: true,
            showBadge: true,
            showDots: true,
            showAlerts: false,
            showCommandBar: true,
            dock: null,
        }, saved);
        if (this.state.mode !== "attached") this.state.mode = "float";
        if (!this.state.folds || typeof this.state.folds !== "object") this.state.folds = {};
        if (!this.state.snoozed || typeof this.state.snoozed !== "object") this.state.snoozed = {};
        if (!this.state.seenAt || typeof this.state.seenAt !== "object") this.state.seenAt = {};
        if (typeof this.state.showStrip !== "boolean") this.state.showStrip = true;
        if (typeof this.state.showBadge !== "boolean") this.state.showBadge = true;
        if (typeof this.state.showDots !== "boolean") this.state.showDots = true;
        if (typeof this.state.showAlerts !== "boolean") this.state.showAlerts = false;
        if (typeof this.state.showCommandBar !== "boolean") this.state.showCommandBar = true;

        this.chipsData = loadChipsData();
        this.notes = loadNotesData();

        this.onResize = () => { this.schedulePlace(); this.repositionBuilder(); this.positionWhereCard(); this.syncToastOffset(); };
        this.onDockChange = () => { this.fitStrip(); if (this.whereEl) this.positionWhereCard(); this.syncToastOffset(); };
        this.onVisible = () => this.visibilityChanged();
        this.onSelected = () => this.selectedChanged();
        this.onChannels = () => this.channelsChanged();
        this.onReadState = () => this.readStateChanged();
        this.onMessages = () => this.onMessagesChanged();
        this.onNavOver = event => this.navMouseOver(event);
        this.onNavOut = event => this.navMouseOut(event);
        this.onNavScroll = () => this.hideNavCard();
        this.onDocKeyDown = event => this.docKeyDown(event);
        this.onDocMouseDown = event => this.docMouseDown(event);
    }

    start() {
        if (this.root || this.timer) this.stop();
        this.findModules();
        BdApi.DOM.addStyle("AgentsPanel", CSS);

        this.root = el("div", "ap-root");
        this.root.setAttribute("role", "region");
        this.root.setAttribute("aria-label", "Agents inbox");
        this.root.addEventListener("click", event => this.onClick(event));
        this.root.addEventListener("keydown", event => this.onKey(event));
        this.root.addEventListener("mousedown", event => this.onMouseDown(event));
        this.root.addEventListener("input", event => this.onInput(event));
        this.root.addEventListener("dblclick", event => {
            if (performance.now() - (this.toggledAt || 0) < 500) return;
            if (event.target.closest(".ap-header") && !event.target.closest("button")) this.toggleCollapsed();
        });
        document.body.appendChild(this.root);

        this.installPublicSurface();

        this.listen("SelectedChannelStore", this.onSelected);
        this.listen("ChannelStore", this.onChannels);
        this.listen("ReadStateStore", this.onReadState);
        this.listen("MessageStore", this.onMessages);
        window.addEventListener("resize", this.onResize);
        window.addEventListener("dk-dock-change", this.onDockChange);
        document.addEventListener("visibilitychange", this.onVisible);
        document.addEventListener("keydown", this.onDocKeyDown);
        document.addEventListener("mousedown", this.onDocMouseDown, true);
        if (typeof MutationObserver === "function") {
            this.barObserver = new MutationObserver(() => this.schedulePlace());
            this.barObserver.observe(document.documentElement, {attributes: true, attributeFilter: ["data-cv-nosidebar"]});
            this.layerObserver = new MutationObserver(() => this.scheduleCovered());
            this.observeLayers();
        }

        this.wasHidden = !!document.hidden;
        if (this.state.showDots) this.ensureDotsBaseStyle();
        this.load(true);
        this.bindNavHover();
        if (!document.hidden) this.runSelfCheck(Date.now());
        this._dkStart = true;
        this.renderAll();
        this._dkStart = false;
        this.updateCovered();
        this.timer = setInterval(() => this.tick(), POLL_MS);
    }

    stop() {
        clearInterval(this.timer);
        this.timer = 0;
        clearTimeout(this.readTimer);
        this.readTimer = 0;
        clearTimeout(this.whereTimer);
        this.whereTimer = 0;
        for (const t of this.timers) clearTimeout(t);
        this.timers.clear();
        if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = 0; this.save(); }
        if (this.noteSaveTimer) { clearTimeout(this.noteSaveTimer); this.noteSaveTimer = 0; this.saveNotes(); }
        if (this.raf) cancelAnimationFrame(this.raf);
        if (this.storeRaf) cancelAnimationFrame(this.storeRaf);
        if (this.coveredRaf) cancelAnimationFrame(this.coveredRaf);
        this.raf = this.storeRaf = this.coveredRaf = 0;
        if (this.dockObserver) this.dockObserver.disconnect();
        if (this.barObserver) this.barObserver.disconnect();
        this.barObserver = null;
        if (this.layerObserver) this.layerObserver.disconnect();
        this.layerObserver = null;
        this.observedLayers.clear();
        this.dockHeader = null;
        window.removeEventListener("resize", this.onResize);
        window.removeEventListener("dk-dock-change", this.onDockChange);
        document.removeEventListener("visibilitychange", this.onVisible);
        document.removeEventListener("keydown", this.onDocKeyDown);
        document.removeEventListener("mousedown", this.onDocMouseDown, true);
        if (this.cleanupPointer) this.cleanupPointer();
        for (const [store, fn] of this.listeners) {
            try { store.removeChangeListener(fn); } catch (error) { /* store gone */ }
        }
        this.listeners = [];
        this.nav = null;
        this.navSource = null;
        this.unbindNavHover();
        if (this.navCard) { this.navCard.remove(); this.navCard = null; }
        this.navHoverId = null;
        this.cancelSidebarScroll();
        if (this.toastBox) { this.toastBox.remove(); this.toastBox = null; }
        this.closeCommandPopovers();
        this.closeWhereCard();
        this.fetchMsgsFn = null;
        this.builderDrafts.clear();
        this.builderDraft = null;
        this.removeCommandBar();
        if (this.dotsBaseStyleEl) { this.dotsBaseStyleEl.remove(); this.dotsBaseStyleEl = null; }
        const orphanBase = document.getElementById(DOTS_BASE_STYLE_ID);
        if (orphanBase) orphanBase.remove();
        if (this.dotsStyleEl) { this.dotsStyleEl.remove(); this.dotsStyleEl = null; }
        const orphanStyle = document.getElementById(DOTS_STYLE_ID);
        if (orphanStyle) orphanStyle.remove();
        this.dotsCssKey = null;
        this.dotsWarning = null;
        this.visibleThreadParents.clear();
        this.lastSelfCheck = 0;
        this.prevStatuses.clear();
        this.statusesInitialized = false;
        this.hiddenFinished = [];
        this.wasHidden = false;
        this.subscribers.clear();
        try { delete window.__ccdmAgentState; } catch (error) { window.__ccdmAgentState = undefined; }
        this.removeStrip();
        if (window.__dcDock) {
            const dock = dkDock();
            dock.hint(false);
            if (this.root) dock.release("agents");
        }
        if (this.root) this.root.remove();
        this.root = null;
        this.expandedShell = null;
        this.panelBuilt = false;
        this.panelKey = null;
        this.stripKey = null;
        this.fileSig = null;
        BdApi.DOM.removeStyle("AgentsPanel");
    }

    // ---- public surface for peer plugins ---------------------------------------------------
    installPublicSurface() {
        const self = this;
        window.__ccdmAgentState = {
            get(channelId) {
                const c = self.byId.get(String(channelId));
                return c ? Object.assign({}, c) : null;
            },
            all() {
                return self.conversations.map(c => Object.assign({}, c));
            },
            subscribe(fn) {
                if (typeof fn !== "function") return () => {};
                self.subscribers.add(fn);
                return () => { self.subscribers.delete(fn); };
            },
            get generatedAt() {
                return self.data && self.data.generated_at ? self.data.generated_at : null;
            },
            get counts() {
                return self.data && self.data.counts ? Object.assign({}, self.data.counts) : null;
            },
            get choices() {
                return self.data && self.data.choices ? self.data.choices : null;
            },
            get remindersOff() {
                return self.data && typeof self.data.reminders_off === "boolean" ? self.data.reminders_off : null;
            },
        };
    }

    notifySubscribers() {
        if (!this.subscribers.size) return;
        const payload = {
            generatedAt: this.data && this.data.generated_at ? this.data.generated_at : null,
            counts: this.data && this.data.counts ? Object.assign({}, this.data.counts) : null,
            choices: this.data && this.data.choices ? this.data.choices : null,
            conversations: this.conversations.map(c => Object.assign({}, c)),
        };
        for (const fn of Array.from(this.subscribers)) {
            try { fn(payload); } catch (error) { console.error("[AgentsPanel] subscriber failed", error); }
        }
    }

    // ---- Discord stores & helpers ----------------------------------------------------------
    findModules() {
        const W = BdApi.Webpack;
        const store = name => { try { return W.getStore(name) || null; } catch (error) { return null; } };
        this.stores = {
            ChannelStore: store("ChannelStore"),
            SelectedChannelStore: store("SelectedChannelStore"),
            SelectedGuildStore: store("SelectedGuildStore"),
            ReadStateStore: store("ReadStateStore"),
            GuildStore: store("GuildStore"),
            MessageStore: store("MessageStore"),
            UserStore: store("UserStore"),
        };
    }

    listen(name, fn) {
        const store = this.stores[name];
        if (!store || typeof store.addChangeListener !== "function") return;
        try { store.addChangeListener(fn); this.listeners.push([store, fn]); } catch (error) { /* ignore */ }
    }

    later(fn, ms) {
        const t = setTimeout(() => { this.timers.delete(t); if (this.root) fn(); }, ms);
        this.timers.add(t);
        return t;
    }

    // Discord's router transition, looked up on first use (same fallback chain as PinnedChannels:
    // getByKeys("transitionTo","replaceWith") -> getByKeys("transitionTo") -> bare-export "Transitioning to").
    navFn() {
        if (this.nav) return this.nav;
        try {
            const mod = BdApi.Webpack.getByKeys("transitionTo", "replaceWith");
            if (mod && typeof mod.transitionTo === "function") { this.navSource = "keys"; this.nav = path => mod.transitionTo(path); }
        } catch (error) { /* try next */ }
        if (!this.nav) {
            try {
                const mod = BdApi.Webpack.getByKeys("transitionTo");
                if (mod && typeof mod.transitionTo === "function") { this.navSource = "keys"; this.nav = path => mod.transitionTo(path); }
            } catch (error) { /* try bare export */ }
        }
        if (!this.nav) {
            try {
                const fn = BdApi.Webpack.getModule(m => typeof m === "function" && String(m).includes("Transitioning to"), {searchExports: true});
                if (fn) { this.navSource = "bare"; this.nav = path => fn(path); }
            } catch (error) { /* try getByStrings */ }
        }
        if (!this.nav && typeof BdApi.Webpack.getByStrings === "function") {
            try {
                const fn = BdApi.Webpack.getByStrings("Transitioning to", {searchExports: true});
                if (typeof fn === "function") { this.navSource = "strings"; this.nav = path => fn(path); }
            } catch (error) { /* stays null */ }
        }
        return this.nav || null;
    }

    // True when Discord knows neither the thread nor its parent channel, while it does know other CCDM channels
    // (so the store is loaded). An archived thread still has a known parent, so it is not "gone".
    isGoneFromDiscord(conv) {
        const CS = this.stores && this.stores.ChannelStore;
        if (!CS || typeof CS.getChannel !== "function" || !conv || !conv.parent_channel_id) return false;
        try {
            if (CS.getChannel(String(conv.channel_id)) || CS.getChannel(String(conv.parent_channel_id))) return false;
            if (this.storeKnowsCcdm === undefined || this.storeKnowsCcdmFor !== this.conversations) {
                this.storeKnowsCcdmFor = this.conversations;
                this.storeKnowsCcdm = this.conversations.some(c => !!CS.getChannel(String(c.channel_id)));
            }
            return !!this.storeKnowsCcdm;
        } catch (error) { return false; }
    }

    // Resolve guild through ChannelStore(channel_id), falling back to ChannelStore(parent_channel_id)
    // so archived or unjoined threads can still be jumped to cleanly.
    resolveGuildId(conv) {
        const CS = this.stores.ChannelStore;
        if (!CS || typeof CS.getChannel !== "function") return null;
        try {
            const ch = CS.getChannel(conv.channel_id);
            if (ch && ch.guild_id) return String(ch.guild_id);
            if (conv.parent_channel_id) {
                const parent = CS.getChannel(conv.parent_channel_id);
                if (parent && parent.guild_id) return String(parent.guild_id);
            }
        } catch (error) { /* ignore */ }
        return null;
    }

    hasReadState() {
        const RS = this.stores.ReadStateStore;
        return !!(RS && typeof RS.hasUnread === "function");
    }

    // Finding 8: if Discord renames ReadStateStore or hasUnread is missing, treat rows as new so replies
    // are never silently buried in "Your turn (read)" and show a footer note.
    isUnread(channelId) {
        if (!this.hasReadState()) return true;
        try { return !!this.stores.ReadStateStore.hasUnread(String(channelId)); }
        catch (error) { return true; }
    }

    currentChannelId() {
        const S = this.stores.SelectedChannelStore;
        if (!S || typeof S.getChannelId !== "function") return null;
        try {
            const id = S.getChannelId();
            return id ? String(id) : null;
        } catch (error) { return null; }
    }

    currentGuildId() {
        const SG = this.stores.SelectedGuildStore;
        if (SG && typeof SG.getGuildId === "function") {
            try {
                const gid = SG.getGuildId();
                if (gid) return String(gid);
            } catch (error) { /* fallback below */ }
        }
        const cid = this.currentChannelId();
        const CS = this.stores.ChannelStore;
        if (cid && CS && typeof CS.getChannel === "function") {
            try {
                const ch = CS.getChannel(cid);
                if (ch && ch.guild_id) return String(ch.guild_id);
            } catch (error) { /* ignore */ }
        }
        return null;
    }

    visibilityChanged() {
        if (document.hidden) {
            this.wasHidden = true;
            this.hideNavCard();
            return;
        }
        if (this.root) this.tick();
    }

    save() { BdApi.Data.save("AgentsPanel", "state", this.state); }

    saveSoon() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => { this.saveTimer = 0; this.save(); }, 1000);
    }

    // ---- single shared poll & mtime-gated file read ----------------------------------------
    tick() {
        if (!this.root || document.hidden) return;
        this.load(false);
        this.flushAwayAlerts();
        this.bindNavHover();
        this.observeLayers();
        this.updateCovered();
        const now = Date.now();
        if (now - this.lastSelfCheck >= SELF_CHECK_MS) this.runSelfCheck(now);
        this.renderAll();
        if (this.state.collapsed) this.watchDock();
    }

    load(force) {
        let stat;
        try { stat = this.fs.statSync(this.dataFile); }
        catch (error) {
            this.error = "missing";
            this.fileSig = null;
            return false;
        }
        const sig = String(stat.mtimeMs) + ":" + String(stat.size);
        if (!force && sig === this.fileSig && this.data) {
            this.error = null;
            return false;
        }
        let text;
        try { text = String(this.fs.readFileSync(this.dataFile, "utf8")); }
        catch (error) {
            this.error = "missing";
            this.fileSig = null;
            return false;
        }
        try {
            const parsed = JSON.parse(text);
            if (!parsed || !Array.isArray(parsed.conversations)) throw new Error("missing conversations array");
            this.data = parsed;
            this.fileSig = sig;
            this.error = null;
            this.conversations = parsed.conversations.filter(c => c && typeof c === "object" && c.channel_id);
            this.byId = new Map();
            for (const c of this.conversations) this.byId.set(String(c.channel_id), c);
            this.applyLiveNames();
            this.detectFinishedTransitions();
            this.pruneSnoozes();
            this.notifySubscribers();
            return true;
        } catch (error) {
            this.error = "invalid";
            this.fileSig = null;
            return false;
        }
    }

    // ---- snooze helpers (Finding 4: include status + working_since so a hidden thread that turns stuck reappears) ----
    snoozeKey(conv) {
        return String(conv.channel_id) + "|" + String(conv.status || "") + "|" + String(conv.turn_end_seen || "") + "|" + String(conv.working_since || "");
    }

    isSnoozed(conv) {
        const saved = this.state.snoozed[String(conv.channel_id)];
        return !!saved && saved === this.snoozeKey(conv);
    }

    snooze(channelId) {
        const conv = this.byId.get(String(channelId));
        if (!conv) return;
        this.state.snoozed[String(channelId)] = this.snoozeKey(conv);
        this.save();
        this.renderAll();
    }

    unhideAll() {
        if (!Object.keys(this.state.snoozed).length) return;
        this.state.snoozed = {};
        this.save();
        this.renderAll();
    }

    // Next turn updates turn_end_seen -> snooze entry no longer matches -> row returns automatically.
    pruneSnoozes() {
        let changed = false;
        for (const cid of Object.keys(this.state.snoozed)) {
            const conv = this.byId.get(cid);
            if (!conv || this.state.snoozed[cid] !== this.snoozeKey(conv)) {
                delete this.state.snoozed[cid];
                changed = true;
            }
        }
        if (changed) this.saveSoon();
    }

    noteSeen(cid, now = Date.now()) {
        if (!cid) return;
        const k = String(cid);
        if (!this.state.seenAt || typeof this.state.seenAt !== "object") this.state.seenAt = {};
        if (this.state.seenAt[k] && now - this.state.seenAt[k] < 1000) return;
        this.state.seenAt[k] = now;
        const keys = Object.keys(this.state.seenAt);
        if (keys.length > 150) {
            for (const id of keys) if (!this.byId.has(id)) delete this.state.seenAt[id];
            const rem = Object.keys(this.state.seenAt);
            if (rem.length > 150) {
                rem.sort((a, b) => (this.state.seenAt[b] || 0) - (this.state.seenAt[a] || 0));
                for (const id of rem.slice(150)) delete this.state.seenAt[id];
            }
        }
        this.saveSoon();
    }

    cancelSidebarScroll() {
        if (this.scrollScanCancel) {
            try { this.scrollScanCancel(); } catch (error) { /* ignore */ }
            this.scrollScanCancel = null;
        }
    }

    findSidebarScroller() {
        const byId = document.getElementById("channels");
        if (byId && byId.clientHeight > 0) return byId;
        const nav = document.querySelector('div[class*="sidebarList_"] nav, div[class*="sidebar_"] nav[aria-label*="Channels"], nav[aria-label*="Channels"]');
        if (nav) {
            const sc = nav.querySelector('[class*="scroller_"]');
            if (sc && sc.clientHeight > 0) return sc;
            if (nav.clientHeight > 0) return nav;
        }
        return document.querySelector('div[class*="sidebarList_"] [class*="scroller_"]') || null;
    }

    findChannelRow(cid) {
        if (!cid || !/^\d+$/.test(String(cid))) return null;
        return document.querySelector('[data-list-item-id="channels___' + cid + '"]');
    }

    scrollRowIntoCenter(el, scroller, smooth) {
        if (!el || !scroller) return false;
        const er = el.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
        if (er.height <= 0 || sr.height <= 0) return false;
        if (er.top >= sr.top + 8 && er.bottom <= sr.bottom - 8) return true;
        const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        try {
            el.scrollIntoView({block: "center", inline: "nearest", behavior: smooth && !reduced ? "smooth" : "auto"});
        } catch (error) {
            const targetTop = scroller.scrollTop + (er.top - sr.top) - (sr.height - er.height) / 2;
            scroller.scrollTop = Math.max(0, Math.round(targetTop));
        }
        return true;
    }

    tryFiberScrollToChannel(scroller, cid) {
        try {
            let key = null;
            for (const k of Object.keys(scroller)) {
                if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) { key = k; break; }
            }
            if (!key) return false;
            let fiber = scroller[key];
            for (let depth = 0; fiber && depth < 24; depth++, fiber = fiber.return) {
                const sn = fiber.stateNode;
                if (sn && typeof sn.scrollToChannel === "function") { sn.scrollToChannel(cid); return true; }
                const mp = fiber.memoizedProps;
                if (mp && typeof mp.scrollToChannel === "function") { mp.scrollToChannel(cid); return true; }
            }
        } catch (error) { /* ignore fiber changes */ }
        return false;
    }

    scrollSidebarToChannel(channelId) {
        this.cancelSidebarScroll();
        if (!this.root || !channelId || document.hidden) return;
        if (document.documentElement.hasAttribute("data-cv-nosidebar") || this.isCoveredByDiscord()) return;
        const cid = String(channelId);
        if (!/^\d+$/.test(cid)) return;
        const scroller = this.findSidebarScroller();
        if (!scroller) return;

        // 1. Fast path: row already mounted in the sidebar DOM
        const direct = this.findChannelRow(cid);
        if (direct) {
            this.scrollRowIntoCenter(direct, scroller, true);
            return;
        }

        // 2. Try Discord's own React sidebar scrollToChannel if exposed
        if (this.tryFiberScrollToChannel(scroller, cid)) {
            this.later(() => {
                const row = this.findChannelRow(cid);
                const sc = this.findSidebarScroller();
                if (row && sc) this.scrollRowIntoCenter(row, sc, true);
            }, 120);
            return;
        }

        const conv = this.byId.get(cid);
        let parentId = conv && conv.parent_channel_id ? String(conv.parent_channel_id) : null;
        if (!parentId && this.stores.ChannelStore && typeof this.stores.ChannelStore.getChannel === "function") {
            try {
                const ch = this.stores.ChannelStore.getChannel(cid);
                if (ch && ch.parent_id) parentId = String(ch.parent_id);
            } catch (error) { /* ignore */ }
        }

        // 3. Parent channel already in DOM -> scroll parent into view so child threads render
        if (parentId) {
            const pRow = this.findChannelRow(parentId);
            if (pRow) {
                this.scrollRowIntoCenter(pRow, scroller, true);
                this.later(() => {
                    const row = this.findChannelRow(cid);
                    const sc = this.findSidebarScroller();
                    if (row && sc) this.scrollRowIntoCenter(row, sc, true);
                }, 140);
                return;
            }
        }

        // 4. Virtualized list scan (cancelable on user scroll/click or channel switch)
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (maxTop <= 20) return;
        const origTop = scroller.scrollTop;
        const step = Math.max(180, Math.floor(scroller.clientHeight * 0.75));
        let pos = 0, frames = 0, rafId = 0, done = false, parentTop = null;
        const onUser = () => stop(false);
        const stop = restore => {
            if (done) return;
            done = true;
            if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
            scroller.removeEventListener("wheel", onUser);
            scroller.removeEventListener("mousedown", onUser);
            if (this.scrollScanCancel === cancelFn) this.scrollScanCancel = null;
            if (restore) scroller.scrollTop = origTop;
        };
        const cancelFn = () => stop(false);
        this.scrollScanCancel = cancelFn;
        scroller.addEventListener("wheel", onUser, {passive: true});
        scroller.addEventListener("mousedown", onUser, {passive: true});

        const tick = () => {
            if (done || !this.root) return;
            const row = this.findChannelRow(cid);
            if (row) {
                stop(false);
                this.scrollRowIntoCenter(row, scroller, false);
                return;
            }
            if (parentId && parentTop === null && this.findChannelRow(parentId)) {
                parentTop = scroller.scrollTop;
            }
            if (pos > maxTop || frames >= 28) {
                stop(false);
                if (parentTop !== null) {
                    scroller.scrollTop = parentTop;
                    this.later(() => {
                        const pr = this.findChannelRow(parentId);
                        if (pr) this.scrollRowIntoCenter(pr, scroller, false);
                    }, 50);
                } else {
                    scroller.scrollTop = origTop;
                }
                return;
            }
            scroller.scrollTop = Math.min(pos, maxTop);
            pos += step;
            frames++;
            rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
    }

    // ---- store reactions -------------------------------------------------------------------
    selectedChanged() {
        if (!this.root) return;
        const curCid = this.currentChannelId();
        const curConv = curCid ? this.byId.get(curCid) : null;
        if (curConv && curConv.kind === "thread" && curConv.status === "your-turn") {
            this.noteSeen(curCid);
            this.renderPanel();
        }
        if (curCid) this.later(() => {
            if (this.currentChannelId() === curCid) this.scrollSidebarToChannel(curCid);
        }, 80);
        this.bindNavHover();
        this.closeCommandPopovers();
        this.renderStrip();
        this.renderCommandBar();
        if (this.whereEl) {
            if (this.noteSaveTimer) { clearTimeout(this.noteSaveTimer); this.noteSaveTimer = 0; this.saveNotes(); this.renderPanel(); }
            this.whereLinkSearch = "";
            this.whereLinkCap = WHERE_MAX_LINKS;
            this.whereMediaCap = WHERE_MAX_MEDIA;
            this.whereLoading = false;
            this.whereEnd = false;
            this.whereKey = null;
            this.whereSnapshot = null;
            this.whereCache = null;
            this.whereMediaNodes.clear();
            if (this.whereShell) {
                if (this.whereShell.linkSearch) this.whereShell.linkSearch.value = "";
                if (this.whereShell.noteIn) this.whereShell.noteIn.value = this.noteFor(this.currentChannelId() || "");
            }
            this.renderWhereCard();
        }
        for (const ms of [60, 220]) this.later(() => { this.renderStrip(); this.renderCommandBar(); }, ms);
    }

    // W3b Finding 8: skip while hidden and never reset panelKey (rowSig already tracks guild resolution).
    // CCDM stores a thread's name once, when the thread is created. Discord knows the current name, so prefer it (renames show up).
    applyLiveNames() {
        const CS = this.stores && this.stores.ChannelStore;
        if (!CS || typeof CS.getChannel !== "function") return;
        for (const c of this.conversations) {
            if (c.kind !== "thread") continue;
            try {
                const ch = CS.getChannel(String(c.channel_id));
                if (ch && typeof ch.name === "string" && ch.name && ch.name !== c.name) c.name = ch.name;
            } catch (error) { /* keep CCDM's name */ }
        }
    }

    channelsChanged() {
        if (!this.root || document.hidden || this.storeRaf) return;
        this.storeRaf = requestAnimationFrame(() => {
            this.storeRaf = 0;
            if (!this.root || document.hidden) return;
            this.applyLiveNames();
            this.renderPanel();
            this.updateDotsStyle();
            this.fitStrip();
        });
    }

    readStateChanged() {
        if (!this.root || document.hidden || this.readTimer) return;
        const run = () => {
            this.readTimer = 0;
            this.readAt = performance.now();
            if (this.root && !document.hidden) {
                this.renderPanel();
                this.updateDotsStyle();
            }
        };
        const wait = READ_THROTTLE_MS - (performance.now() - this.readAt);
        if (wait > 0) this.readTimer = setTimeout(run, wait);
        else this.readTimer = setTimeout(run, 0);
    }

    folded(key) {
        if (key in this.state.folds) return !!this.state.folds[key];
        return !!DEFAULT_FOLDS[key];
    }

    // ---- data view model (5 groups, threads only, ReadStateStore unread/read split) --------
    model(now) {
        const data = this.data;
        const generated = data && data.generated_at ? Date.parse(data.generated_at) : NaN;
        const ageMs = isNaN(generated) ? null : Math.max(0, now - generated);
        const stale = ageMs !== null && ageMs > STALE_MS;
        const q = this.filterText.trim().toLowerCase();

        const problemsAll = [];
        const newReplyAll = [];
        const workingAll = [];
        const readAll = [];
        const olderAll = [];
        const nextUnread = new Set();
        let snoozedCount = 0;

        for (const c of this.conversations) {
            // Project channels are left out of the Agents panel lists.
            if (c.kind !== "thread") continue;
            // CCDM still remembers threads whose channel was deleted in Discord. They cannot be opened, so leave them out.
            if (this.isGoneFromDiscord(c)) continue;
            if (this.isSnoozed(c)) { snoozedCount++; continue; }

            // Finding 1: operator-stopped threads are never a problem; failed threads older than 3 days move to Older.
            if (isProblem(c, now)) {
                problemsAll.push(c);
            } else if (c.status === "working") {
                workingAll.push(c);
            } else if (c.status === "your-turn") {
                if (isOldThread(c, now)) olderAll.push(c);
                else if (this.isUnread(c.channel_id)) { nextUnread.add(c.channel_id); newReplyAll.push(c); }
                else {
                    if (this.prevUnread.has(c.channel_id)) this.noteSeen(c.channel_id, now);
                    readAll.push(c);
                }
            } else {
                // paused, idle, operator-stopped, or >3d failed threads go in Older (collapsed)
                olderAll.push(c);
            }
        }
        this.prevUnread = nextUnread;

        // Problems: stuck -> unanswered -> failed, oldest first within each
        problemsAll.sort((a, b) => {
            const ra = problemRank(a), rb = problemRank(b);
            if (ra !== rb) return ra - rb;
            const ta = parseMs(a.working_since || a.waiting_since), tb = parseMs(b.working_since || b.waiting_since);
            if (ta !== tb) return ta - tb;
            return cmpName(a, b);
        });
        // New reply: longest wait first
        newReplyAll.sort((a, b) => {
            const ta = parseMs(a.waiting_since), tb = parseMs(b.waiting_since);
            if (ta !== tb) return ta - tb;
            return cmpName(a, b);
        });
        // Working: oldest start first
        workingAll.sort((a, b) => {
            const ta = parseMs(a.working_since || a.last_owner_activity_at);
            const tb = parseMs(b.working_since || b.last_owner_activity_at);
            if (ta !== tb) return ta - tb;
            return cmpName(a, b);
        });
        // Your turn (seen): most recently seen first, falling back to newest reply first
        const seenKey = c => {
            const w = parseMs(c.waiting_since, -Infinity);
            const s = this.state.seenAt && typeof this.state.seenAt[c.channel_id] === "number" ? this.state.seenAt[c.channel_id] : -Infinity;
            return Math.max(w, s);
        };
        readAll.sort((a, b) => {
            const ta = seenKey(a), tb = seenKey(b);
            if (ta !== tb) return tb - ta;
            return cmpName(a, b);
        });
        // Older: newest activity first so recent older/paused threads are easiest to reach
        olderAll.sort((a, b) => {
            const ta = parseMs(a.waiting_since || a.last_owner_activity_at, -Infinity);
            const tb = parseMs(b.waiting_since || b.last_owner_activity_at, -Infinity);
            if (ta !== tb) return tb - ta;
            return cmpName(a, b);
        });

        const match = c => !q || (c.project || "").toLowerCase().includes(q) || (c.name || "").toLowerCase().includes(q);
        // Item 5: Badge = New reply + Failed + Stuck + Unanswered
        const badgeCount = problemsAll.length + newReplyAll.length;

        return {
            data, generated, ageMs, stale, q, snoozedCount, badgeCount,
            problemsAll, newReplyAll, workingAll, readAll, olderAll,
            problems: problemsAll.filter(match),
            newReply: newReplyAll.filter(match),
            working: workingAll.filter(match),
            read: readAll.filter(match),
            older: olderAll.filter(match),
        };
    }

    // ---- rendering -------------------------------------------------------------------------
    renderAll() {
        this.renderPanel();
        this.renderStrip();
        this.renderCommandBar();
        this.updateDotsStyle();
    }

    renderPanel() {
        if (!this.root) return;
        const now = Date.now();
        const m = this.model(now);
        const collapsed = !!this.state.collapsed;
        const readOk = this.hasReadState();

        // Finding 13: never bucket by 10 s; use displayed text (whole minutes when expanded, none when collapsed).
        const rowSig = list => list.map(c => [
            c.channel_id, c.status, c.session, this.dotKindFor(c, now), rowRightText(c, now),
            c.context_pct, c.queue_position, c.stop_reason, this.resolveGuildId(c), this.noteFor(c.channel_id),
        ]);
        const updatedText = collapsed ? null : updatedLabel(m);
        const sig = JSON.stringify([
            collapsed, this.state.mode, this.error, m.stale, m.stale ? clock24(m.generated) : null, updatedText, readOk,
            m.badgeCount, this.state.showStrip, this.state.showBadge, this.state.showDots, this.state.showAlerts, this.state.showCommandBar, this.dotsWarning,
            collapsed ? null : this.state.folds, collapsed ? null : m.q, m.snoozedCount,
            rowSig(m.problems), rowSig(m.newReply), rowSig(m.working),
            collapsed ? m.read.length : rowSig(m.read),
            collapsed ? m.older.length : rowSig(m.older),
        ]);
        if (sig === this.panelKey && this.panelBuilt) return;
        this.panelKey = sig;
        this.panelBuilt = true;
        this.panelRenders++;

        this.root.classList.toggle("ap-collapsed", collapsed);
        this.root.classList.toggle("ap-attached", !collapsed && this.state.mode === "attached");
        this.root.classList.toggle("ap-stale", m.stale);

        if (collapsed) {
            this.expandedShell = null;
            const next = el("div");
            next.appendChild(this.renderOrb(m));
            next.appendChild(this.renderCard(m, now));
            morphChildren(this.root, next);
            this.place();
            return;
        }

        if (!this.expandedShell) {
            this.root.textContent = "";
            const headerSlot = el("div", "ap-header-slot");
            const bannerSlot = el("div", "ap-banner-slot");
            const filterWrap = el("div", "ap-filter-bar");
            const filterInput = el("input", "ap-filter");
            filterInput.type = "text";
            filterInput.placeholder = "Filter by project or thread…";
            filterInput.setAttribute("aria-label", "Filter conversations");
            filterInput.spellcheck = false;
            filterInput.value = this.filterText;
            const clearBtn = el("button", "ap-filter-clear", "×");
            clearBtn.type = "button";
            clearBtn.setAttribute("data-act", "clear-filter");
            clearBtn.setAttribute("aria-label", "Clear filter");
            clearBtn.title = "Clear filter";
            const hiddenBtn = el("button", "ap-hidden-btn");
            hiddenBtn.type = "button";
            hiddenBtn.setAttribute("data-act", "unhide-all");
            hiddenBtn.title = "Show hidden conversations again";
            filterWrap.append(filterInput, clearBtn, hiddenBtn);

            const bodyEl = el("div", "ap-body");
            const footerSlot = el("div", "ap-footer-slot");
            const grip = el("div", "ap-grip");
            grip.title = "Drag to resize. Double-click to reset size.";
            grip.addEventListener("dblclick", () => { this.state.w = null; this.state.h = null; this.save(); this.place(); });

            this.root.append(headerSlot, bannerSlot, filterWrap, bodyEl, footerSlot, grip);
            this.expandedShell = {headerSlot, bannerSlot, filterInput, clearBtn, hiddenBtn, bodyEl, footerSlot};
        }

        const sh = this.expandedShell;
        if (sh.filterInput.value !== this.filterText) sh.filterInput.value = this.filterText;
        sh.clearBtn.classList.toggle("ap-off", !this.filterText);
        sh.hiddenBtn.classList.toggle("ap-off", !m.snoozedCount);
        if (m.snoozedCount) sh.hiddenBtn.textContent = m.snoozedCount + " hidden · Show";

        const nextHeader = el("div");
        nextHeader.appendChild(this.renderHeader(m));
        morphChildren(sh.headerSlot, nextHeader);

        const nextBanner = el("div");
        const banner = this.renderBanner(m);
        if (banner) nextBanner.appendChild(banner);
        morphChildren(sh.bannerSlot, nextBanner);

        const nextBody = el("div");
        this.fillBody(nextBody, m, now);
        morphChildren(sh.bodyEl, nextBody);

        const nextFooter = el("div");
        nextFooter.appendChild(this.renderFooter(m));
        morphChildren(sh.footerSlot, nextFooter);

        this.place();
    }

    // Finding 9: unified colour legend everywhere — Red = problem, Green = new reply / your turn, Blue = working, Grey = quiet / stale.
    orbState(m) {
        const problems = m.problemsAll.length;
        const newReply = m.newReplyAll.length;
        const working = m.workingAll.length;
        let ring = "grey", state = "idle", words;
        if (!m.data) {
            state = "none";
            ring = "grey";
            words = this.error === "invalid" ? "agent status file is damaged, run install.sh" : "no data yet";
        } else {
            const parts = [];
            if (problems) parts.push(problems + (problems === 1 ? " problem" : " problems"));
            if (newReply) parts.push(newReply + " new reply");
            if (working) parts.push(working + " working");
            words = parts.length ? parts.join(", ") : "all quiet";
            if (m.stale) { state = "stale"; ring = "grey"; }
            else if (problems > 0) { state = "problems"; ring = "red"; }
            else if (newReply > 0) { state = "new-reply"; ring = "green"; }
            else if (working > 0) { state = "working"; ring = "blue"; }
            else { state = "idle"; ring = "idle"; }
        }
        let label = "Agents: " + words + ".";
        if (m.stale) label += " " + staleText(m.generated);
        return {state, ring, badge: m.badgeCount, label: label + " Expand panel"};
    }

    renderOrb(m) {
        const s = this.orbState(m);
        const orb = keyed("button", "ap-orb ap-orb-" + s.ring, "orb");
        orb.type = "button";
        orb.setAttribute("data-act", "collapse");
        orb.setAttribute("data-state", s.state);
        orb.setAttribute("aria-expanded", "false");
        orb.setAttribute("aria-label", s.label);
        orb.appendChild(icon("agents"));
        if (this.state.showBadge && s.badge > 0) {
            const badge = keyed("span", "ap-orb-badge" + (m.problemsAll.length ? " ap-orb-badge-red" : " ap-orb-badge-green"), "badge", s.badge > 99 ? "99+" : String(s.badge));
            orb.appendChild(badge);
        }
        return orb;
    }

    renderCard(m, now) {
        const card = keyed("div", "ap-card", "card");
        card.setAttribute("aria-hidden", "true");
        const head = el("div", "ap-card-head");
        const title = el("span", "ap-title");
        title.appendChild(icon("agents"));
        title.appendChild(el("span", null, "Agents"));
        head.appendChild(title);
        head.appendChild(this.summaryChips(m));
        card.appendChild(head);

        const mini = el("div", "ap-mini");
        const topItems = m.problemsAll.concat(m.newReplyAll);
        if (!m.data) {
            mini.appendChild(el("div", "ap-mini-line ap-muted", this.error === "invalid" ? "Agent status file is damaged, run install.sh" : "Waiting for agent state…"));
        } else if (!topItems.length && !m.workingAll.length) {
            mini.appendChild(el("div", "ap-mini-line ap-muted", "All caught up — no unread replies or problems."));
        } else {
            for (const c of topItems.slice(0, 4)) {
                const line = el("div", "ap-mini-line");
                line.appendChild(el("span", "ap-dot ap-dk-" + this.dotKindFor(c, now)));
                line.appendChild(el("span", "ap-mini-name", rowLabel(c)));
                line.appendChild(el("span", "ap-mini-when", rowRightText(c, now)));
                mini.appendChild(line);
            }
            if (topItems.length > 4) mini.appendChild(el("div", "ap-mini-line ap-muted", "+" + (topItems.length - 4) + " more"));
            if (!topItems.length && m.workingAll.length) {
                for (const c of m.workingAll.slice(0, 3)) {
                    const line = el("div", "ap-mini-line");
                    line.appendChild(el("span", "ap-dot ap-dk-working"));
                    line.appendChild(el("span", "ap-mini-name", rowLabel(c)));
                    line.appendChild(el("span", "ap-mini-when", rowRightText(c, now)));
                    mini.appendChild(line);
                }
            }
        }
        if (m.stale) mini.appendChild(el("div", "ap-mini-line ap-warn-text", staleText(m.generated)));
        card.appendChild(mini);
        return card;
    }

    summaryChips(m) {
        const chips = el("span", "ap-summary");
        if (!m.data) {
            chips.appendChild(el("span", "ap-chip ap-grey", this.error === "invalid" ? "damaged file" : "no data"));
            return chips;
        }
        const add = (n, cls, word) => {
            if (!n) return;
            const node = el("span", "ap-chip " + cls);
            node.appendChild(el("span", "ap-chip-n", String(n)));
            node.appendChild(document.createTextNode(" " + word));
            chips.appendChild(node);
        };
        add(m.problemsAll.length, "ap-red", m.problemsAll.length === 1 ? "problem" : "problems");
        add(m.newReplyAll.length, "ap-green", "new");
        add(m.workingAll.length, "ap-blue", "working");
        if (!chips.childNodes.length) chips.appendChild(el("span", "ap-chip", "quiet"));
        return chips;
    }

    renderHeader(m) {
        const header = keyed("div", "ap-header", "hdr");
        header.setAttribute("tabindex", "0");
        header.title = "Drag to move · double-click to collapse · arrow keys move when focused";
        const title = el("span", "ap-title");
        title.appendChild(icon("agents"));
        title.appendChild(el("span", null, "Agents"));
        header.appendChild(title);
        header.appendChild(this.summaryChips(m));
        const attached = this.state.mode === "attached";
        if (attached) {
            const colBtn = el("button", "ap-mode dk-col-btn");
            const sp = icon("split"); sp.classList.add("dk-ico-split");
            const st = icon("stack"); st.classList.add("dk-ico-stack");
            colBtn.appendChild(sp);
            colBtn.appendChild(st);
            colBtn.type = "button";
            colBtn.setAttribute("data-act", "col");
            colBtn.setAttribute("aria-label", "Dock beside");
            colBtn.title = "Dock beside";
            header.appendChild(colBtn);
        }
        const modeBtn = el("button", "ap-mode" + (attached ? " ap-mode-on" : ""));
        modeBtn.type = "button";
        modeBtn.setAttribute("data-act", "mode");
        modeBtn.setAttribute("aria-pressed", String(attached));
        modeBtn.setAttribute("aria-label", attached ? "Float" : "Attach to the right side");
        modeBtn.title = attached ? "Float" : "Attach to the right side";
        modeBtn.appendChild(icon(attached ? "float" : "dock"));
        header.appendChild(modeBtn);
        const toggle = el("button", "ap-toggle");
        toggle.type = "button";
        toggle.setAttribute("data-act", "collapse");
        toggle.setAttribute("aria-label", "Collapse panel");
        toggle.setAttribute("aria-expanded", "true");
        toggle.title = "Collapse (Esc)";
        toggle.appendChild(icon("chevron"));
        header.appendChild(toggle);
        return header;
    }

    renderBanner(m) {
        let text = null, cls = "ap-banner";
        if (this.error && m.data) {
            text = this.error === "missing"
                ? "Agent status file could not be read; showing last known state."
                : "Agent status file is damaged, run install.sh; showing last known state.";
            cls += " ap-banner-bad";
        } else if (m.stale) {
            text = staleText(m.generated);
            cls += " ap-banner-warn";
        }
        if (!text) return null;
        const node = keyed("div", cls, "banner");
        node.setAttribute("role", "status");
        node.appendChild(icon(cls.includes("bad") ? "error" : "clock"));
        node.appendChild(el("span", "ap-banner-text", text));
        return node;
    }

    fillBody(body, m, now) {
        if (!m.data) {
            const empty = keyed("div", "ap-empty", "empty");
            empty.appendChild(el("div", "ap-empty-title", this.error === "invalid" ? "Agent status file is damaged, run install.sh" : "Waiting for agent state"));
            empty.appendChild(el("div", "ap-muted", "Expected at:"));
            empty.appendChild(el("div", "ap-path", this.dataFile));
            empty.appendChild(el("div", "ap-muted", "Checked every 5 s while Discord is visible."));
            body.appendChild(empty);
            return;
        }
        const totalMatched = m.problems.length + m.newReply.length + m.working.length + m.read.length + m.older.length;
        if (m.q && !totalMatched) {
            const empty = keyed("div", "ap-empty", "nomatch");
            empty.appendChild(el("div", "ap-muted", 'No threads match "' + this.filterText.trim() + '".'));
            body.appendChild(empty);
            return;
        }

        // Item 6: Five groups in exact order.
        const groups = [
            {key: "problems", label: "Problems", cls: "ap-sec-problems", list: m.problems, empty: "No stuck, unanswered or failed threads.", style: "normal"},
            {key: "newReply", label: "New reply", cls: "ap-sec-new", list: m.newReply, empty: "No unread replies.", style: "unread"},
            {key: "working", label: "Working", cls: "ap-sec-working", list: m.working, empty: "No agents working right now.", style: "normal"},
            {key: "read", label: "Your turn (seen)", cls: "ap-sec-read", list: m.read, empty: "No seen threads waiting for a reply.", style: "dim"},
            {key: "older", label: "Older", cls: "ap-sec-older", list: m.older, empty: "No older threads.", style: "dim"},
        ];

        for (const g of groups) {
            // While filtering, expand any group that has matches so filtered rows are visible immediately.
            const folded = m.q ? g.list.length === 0 : this.folded(g.key);
            const head = keyed("div", "ap-section " + g.cls, "sec:" + g.key);
            head.setAttribute("role", "button");
            head.setAttribute("tabindex", "0");
            head.setAttribute("data-act", "fold");
            head.setAttribute("data-fold", g.key);
            head.setAttribute("aria-expanded", String(!folded));
            const caret = el("span", "ap-caret");
            caret.appendChild(icon("caret"));
            head.append(caret, el("span", "ap-sec-label", g.label), el("span", "ap-count", String(g.list.length)), el("span", "ap-rule"));
            body.appendChild(head);
            if (folded) continue;
            if (!g.list.length) {
                body.appendChild(keyed("div", "ap-group-empty", "empty:" + g.key, m.q ? "No matches in this group." : g.empty));
                continue;
            }
            for (const c of g.list) body.appendChild(this.renderRow(c, g.style, now));
        }
    }

    renderRow(c, rowStyle, now) {
        const guildId = this.resolveGuildId(c);
        const canJump = !!guildId;
        const extra = (rowStyle === "unread" ? " ap-row-unread" : rowStyle === "dim" ? " ap-row-dim" : "") + (canJump ? "" : " ap-row-nojmp");
        const row = keyed("div", "ap-row" + extra, "r:" + c.channel_id);
        row.setAttribute("data-channel-id", c.channel_id);
        row.setAttribute("data-status", c.status || "");

        const main = el("button", "ap-row-main");
        main.type = "button";
        main.setAttribute("data-act", "jump");
        main.setAttribute("data-id", c.channel_id);

        const top = el("div", "ap-row-top");
        const dk = this.dotKindFor(c, now);
        top.appendChild(el("span", "ap-dot ap-dk-" + dk));
        const nameWrap = el("span", "ap-row-title");
        const primary = c.name || c.project || "unknown";
        nameWrap.appendChild(el("span", "ap-row-name", primary));
        if (c.project && c.project !== primary) {
            nameWrap.appendChild(el("span", "ap-row-sep", " · "));
            nameWrap.appendChild(el("span", "ap-row-proj", c.project));
        }
        top.appendChild(nameWrap);

        const rightText = rowRightText(c, now);
        if (rightText) {
            const isAlarm = isProblem(c, now);
            top.appendChild(el("span", "ap-row-time" + (isAlarm ? " ap-red-text" : ""), rightText));
        }
        main.appendChild(top);

        const sub = el("div", "ap-row-sub");
        const modelStr = shortModelLabel(c);
        sub.appendChild(el("span", "ap-row-model", modelStr || "thread"));

        const meta = el("span", "ap-row-meta");
        if (c.status === "your-turn" && (c.session === "stopped" || c.session === "none")) {
            const tag = el("span", "ap-row-tag", "wakes on reply");
            tag.title = "Agent not running, wakes when you reply";
            meta.appendChild(tag);
        }
        if (typeof c.context_pct === "number" && isFinite(c.context_pct)) {
            const pct = clamp(Math.round(c.context_pct), 0, 100);
            const cls = pct >= CTX_RED ? " ap-ctx-red" : pct >= CTX_AMBER ? " ap-ctx-amber" : "";
            meta.appendChild(el("span", "ap-row-ctx" + cls, pct + "%"));
        }
        sub.appendChild(meta);
        main.appendChild(sub);

        const note = this.noteFor(c.channel_id);
        if (note) {
            const noteEl = el("div", "ap-row-note", note);
            noteEl.title = note;
            main.appendChild(noteEl);
        }

        const tipLines = [rowLabel(c) + " — " + statusWord(c, now)];
        const fullM = fullModelLabel(c);
        if (fullM) tipLines.push(fullM);
        if (typeof c.context_pct === "number") tipLines.push("Context: " + Math.round(c.context_pct) + "%");
        if (c.stop_reason) tipLines.push(stopReasonText(c.stop_reason));
        if (canJump) tipLines.push("Click to jump to this thread");
        else tipLines.push("Server unknown — open this server once in Discord to jump");
        main.title = tipLines.join("\n");

        const hide = el("button", "ap-row-hide");
        hide.type = "button";
        hide.setAttribute("data-act", "snooze");
        hide.setAttribute("data-id", c.channel_id);
        hide.setAttribute("aria-label", "Hide " + rowLabel(c) + " until status or turn changes");
        hide.title = "Hide until status or turn changes";
        hide.appendChild(icon("hide"));

        row.append(main, hide);
        return row;
    }

    renderFooter(m) {
        const foot = keyed("div", "ap-footer", "foot");
        const row = el("div", "ap-footer-row");
        const updatedText = updatedLabel(m);
        const upd = el("span", "ap-updated" + (m.stale ? " ap-warn-text" : ""), updatedText);
        if (m.data && !isNaN(m.generated)) upd.title = m.stale ? staleText(m.generated) : "Generated " + new Date(m.generated).toLocaleString();
        row.appendChild(upd);

        const toggles = el("span", "ap-settings");
        const mkToggle = (act, label, on, tip) => {
            const b = el("button", "ap-set-btn" + (on ? " ap-on" : ""), label);
            b.type = "button";
            b.setAttribute("data-act", act);
            b.setAttribute("aria-pressed", String(!!on));
            b.title = tip;
            return b;
        };
        toggles.append(
            mkToggle("toggle-strip", "Header bar", this.state.showStrip, "Show status bar in the channel header"),
            mkToggle("toggle-badge", "Count badge", this.state.showBadge, "Show attention count badge on the dock button"),
            mkToggle("toggle-dots", "Status dots", this.state.showDots, "Show coloured status dots on sidebar rows, pinned chips and side panes"),
            mkToggle("toggle-alerts", "Alerts", this.state.showAlerts, "Show a clickable toast when a thread finishes while you are elsewhere"),
            mkToggle("toggle-cmdbar", "Command bar", this.state.showCommandBar, "Show the quick-insert command bar above the main message box"),
        );
        row.appendChild(toggles);
        foot.appendChild(row);
        if (!this.hasReadState()) {
            foot.appendChild(el("div", "ap-read-warn", "Can't read unread state — showing recent replies as new"));
        }
        if (this.dotsWarning) {
            foot.appendChild(el("div", "ap-dots-warn", this.dotsWarning));
        }
        return foot;
    }

    // ---- conversation strip (in main chat header) ------------------------------------------
    findHeaderChildren() {
        let best = null, bestLeft = Infinity;
        for (const header of document.querySelectorAll(DOM.header.join(","))) {
            if (header.closest(DOM.exclude) || !visible(header)) continue;
            const toolbar = firstMatch(header, DOM.toolbar);
            if (!toolbar || !visible(toolbar)) continue;
            const children = firstMatch(header, DOM.children);
            if (!children || !visible(children)) continue;
            const left = header.getBoundingClientRect().left;
            if (left < bestLeft - 0.5 || (Math.abs(left - bestLeft) <= 0.5 && best && best.header.contains(header))) {
                best = {header, children, toolbar};
                bestLeft = left;
            }
        }
        return best;
    }

    removeStrip() {
        this.observeStripHeader(null);
        if (this.strip) { this.strip.remove(); this.strip = null; }
        this.stripKey = null;
    }

    observeStripHeader(header) {
        if (this.stripRoTarget === header) return;
        if (this.stripRo) { this.stripRo.disconnect(); this.stripRo = null; }
        this.stripRoTarget = header || null;
        if (header && typeof ResizeObserver === "function") {
            this.stripRo = new ResizeObserver(() => this.schedulePlace());
            this.stripRo.observe(header);
        }
    }

    headerBottom() {
        const found = this.findHeaderChildren();
        const hdr = found && found.header ? (found.header.closest('section[class*="title_"]') || found.header) : null;
        const r = hdr ? hdr.getBoundingClientRect() : null;
        return r && r.height > 0 ? Math.max(90, Math.round(r.bottom + 8)) : 90;
    }

    renderStrip() {
        if (!this.root) return;
        if (!this.state.showStrip) { this.removeStrip(); return; }
        const cid = this.currentChannelId();
        const conv = cid ? this.byId.get(cid) : null;
        if (!conv) { this.removeStrip(); return; }

        const pct = typeof conv.context_pct === "number" && isFinite(conv.context_pct) ? clamp(Math.round(conv.context_pct), 0, 100) : null;
        // Item 10: for project channels, show ONLY context % when context.json exists; otherwise nothing.
        if (conv.kind === "channel" && pct === null) { this.removeStrip(); return; }

        const found = this.findHeaderChildren();
        if (!found) { this.removeStrip(); return; }

        const now = Date.now();
        const generated = this.data && this.data.generated_at ? Date.parse(this.data.generated_at) : NaN;
        const stale = !isNaN(generated) && (now - generated) > STALE_MS;
        const isChannel = conv.kind === "channel";
        const provKey = isChannel ? "" : providerKey(conv.provider);
        const fullModelText = isChannel ? "" : fullModelLabel(conv);
        const modelText = isChannel ? "" : stripModelLabel(conv);
        const ctxLevel = pct === null ? "" : pct >= CTX_RED ? "red" : pct >= CTX_AMBER ? "amber" : "ok";
        const compactCmd = compactPhraseFor(conv);

        const key = JSON.stringify([cid, conv.kind, conv.status, provKey, modelText, fullModelText, pct, ctxLevel, compactCmd, stale, conv.stop_reason || "", !!this.whereEl]);
        const mounted = this.strip && (this.strip.parentNode === found.children || this.strip.parentNode === (found.header.closest('section[class*="title_"]') || found.header));
        if (mounted && key === this.stripKey) {
            this.fitStrip();
            return;
        }

        if (!this.strip) {
            this.strip = el("div", "ap-strip");
            this.strip.setAttribute("role", "group");
            // Finding 11: stop every click on the strip from reaching Discord's header; handle context bar & "Where was I".
            this.strip.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                if (event.target.closest && event.target.closest(".ap-ctx")) { this.insertCompact(); return; }
                if (event.target.closest && event.target.closest(".ap-where-btn")) { this.toggleWhereCard(); }
            });
        }

        if (key !== this.stripKey) {
            this.stripKey = key;
            this.stripWrites++;
            this.strip.textContent = "";
            this.strip.setAttribute("aria-label", isChannel ? "Channel context" : "Thread model and context");
            this.strip.setAttribute("data-channel-id", cid);
            this.strip.setAttribute("data-kind", conv.kind);
            this.strip.setAttribute("data-status", conv.status || "channel");
            this.strip.classList.toggle("ap-strip-stale", stale);
            this.strip.classList.toggle("ap-strip-channel", isChannel);

            const extraTips = [];
            if (!isChannel && conv.stop_reason) extraTips.push(stopReasonText(conv.stop_reason));
            if (stale) extraTips.push(staleText(generated));

            if (!isChannel && modelText) {
                const mod = el("span", "ap-strip-model");
                const tipHead = fullModelText || modelText;
                mod.title = [tipHead, ...extraTips].join("\n");
                mod.setAttribute("aria-label", tipHead);
                mod.appendChild(providerLogo(conv.provider));
                mod.appendChild(el("span", "ap-strip-model-txt", modelText));
                this.strip.title = "";
                this.strip.appendChild(mod);
            } else {
                this.strip.title = extraTips.join("\n");
            }

            if (pct !== null) {
                if (!isChannel && modelText) this.strip.appendChild(el("span", "ap-strip-div ap-strip-div-ctx", "|"));
                const btn = el("button", "ap-ctx ap-ctx-" + ctxLevel);
                btn.type = "button";
                btn.setAttribute("data-act", "compact");
                btn.setAttribute("aria-label", "Context " + pct + " percent. Insert " + compactCmd + " in message box");
                btn.title = "Context " + pct + "% · Click to put \"" + compactCmd + "\" in the message box";
                const track = el("span", "ap-ctx-track");
                const fill = el("span", "ap-ctx-fill");
                fill.style.width = pct + "%";
                track.appendChild(fill);
                btn.append(track, el("span", "ap-ctx-pct", pct + "%"));
                this.strip.appendChild(btn);
            }

            if (!isChannel) {
                if (modelText || pct !== null) this.strip.appendChild(el("span", "ap-strip-div ap-strip-div-where", "|"));
                const wb = el("button", "ap-where-btn" + (this.whereEl ? " ap-on" : ""));
                wb.type = "button";
                wb.setAttribute("data-act", "where-was-i");
                wb.setAttribute("aria-expanded", String(!!this.whereEl));
                wb.setAttribute("aria-label", "Where was I");
                wb.title = "Your note, last messages, links and pictures for this thread";
                wb.append(el("span", "ap-wb-ico", "↺"), el("span", "ap-wb-txt", "Where was I"));
                this.strip.appendChild(wb);
            }
        }

        const outerHeader = found.header.closest('section[class*="title_"]') || found.header;
        if (!this.strip.parentNode || (this.strip.parentNode !== found.children && this.strip.parentNode !== outerHeader)) {
            found.children.appendChild(this.strip);
        }
        this.fitStrip();
    }

    // Deterministically place, cap, and compact our strip from Discord's title & toolbar rects
    // (never reading .pc-row) so pinned chips keep room without any layout feedback loop.
    // Keeps Discord's native children_ single-line (nowrap). When same-line space is tight,
    // mounts the strip as a clean row-2 child under section.title_ (width: fit-content) so
    // provider/model/effort/account always stays visible without crushing into a narrow column.
    // Crowding order: (c2) compact "Where was I" to icon -> (c3) show context as "NN%" only.
    fitStrip() {
        if (!this.strip || !this.strip.isConnected) return;
        const found = this.findHeaderChildren();
        if (!found) return;
        const outerHeader = found.header.closest('section[class*="title_"]') || found.header;
        this.observeStripHeader(outerHeader);
        const isChannel = this.strip.classList.contains("ap-strip-channel");
        const hasPins = !!document.querySelector(".pc-root");
        const cr = found.children.getBoundingClientRect();
        const hr = outerHeader.getBoundingClientRect();
        let titleRight = cr.left;
        for (const child of found.children.children) {
            if (child === this.strip) continue;
            const r = child.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) titleRight = Math.max(titleRight, r.right);
        }
        const sameLineGap = Math.max(0, cr.right - titleRight - 10);
        const minSameLine = isChannel ? 85 : 210;
        const wrapped = !isChannel && hr.width > 0 && sameLineGap < minSameLine;

        const targetParent = wrapped ? outerHeader : found.children;
        if (this.strip.parentNode !== targetParent || this.strip.nextSibling !== null) {
            targetParent.appendChild(this.strip);
        }
        this.strip.classList.toggle("ap-strip-wrapped", wrapped);

        let cap;
        if (wrapped) {
            if (hasPins && found.toolbar) {
                let toolLeft = found.toolbar.getBoundingClientRect().left;
                for (const kid of found.toolbar.children) {
                    const r = kid.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) toolLeft = Math.min(toolLeft, r.left);
                }
                const preToolbar = Math.max(0, toolLeft - hr.left - 12);
                const pinReserve = Math.min(96, Math.max(58, Math.round(preToolbar * 0.24)));
                cap = Math.max(160, Math.floor(preToolbar - pinReserve));
            } else {
                cap = Math.max(160, Math.floor(hr.width - 24));
            }
        } else if (isChannel) {
            const reserve = hasPins ? Math.min(110, Math.round(sameLineGap * 0.24)) : 4;
            cap = Math.max(60, Math.floor(sameLineGap - reserve));
        } else {
            const reserve = hasPins ? Math.min(110, Math.round(sameLineGap * 0.24)) : 4;
            const raw = Math.floor(sameLineGap - reserve);
            cap = hasPins ? Math.max(150, Math.min(430, raw)) : Math.max(150, raw);
        }
        const val = cap + "px";
        if (this.strip.style.maxWidth !== val) this.strip.style.maxWidth = val;
        this.strip.classList.toggle("ap-strip-c2", !isChannel && cap < 340);
        this.strip.classList.toggle("ap-strip-c3", !isChannel && cap < 230);
        if (this.whereEl) this.positionWhereCard();
        this.syncToastOffset();
    }

    // Shared box-insert path (reused by header bar compact click, command-bar chips, and "/" builder).
    // Never sends. Never replaces existing text.
    //   mode === "slash":  refuses if box has ANY text or whitespace/newline (slash commands must start the message), leaves draft & clipboard untouched.
    //   mode === "append": if box has text, moves caret to end, adds a space if needed, and appends.
    insertIntoBox(text, opts) {
        const mode = (opts && opts.mode) || "slash";
        const target = mainChatBox();
        if (!target) { this.fallbackCopy(text, "No message box is open"); return false; }
        const editor = slateEditor(target.box);
        const before = {model: editor ? editorText(editor) : null, dom: boxText(target.box)};
        const rawExisting = before.model !== null ? before.model : before.dom;
        const hasAny = rawExisting.length > 0;
        const hasText = rawExisting.trim().length > 0;
        if (mode === "slash" && hasAny) {
            toast('Message box has a draft — clear it first to insert "' + text + '"', "warning");
            return false;
        }
        let payload = text;
        if (mode === "append" && hasText) {
            moveCaretToEnd(target.box, editor);
            payload = (/\s$/.test(rawExisting) ? "" : " ") + text;
        }
        let ok = false;
        try { target.group.emitter.emit("INSERT_TEXT", {plainText: payload}); ok = true; }
        catch (error) { console.error("[AgentsPanel] insert text failed", error); }
        if (ok && ((editor && landed(before.model, editorText(editor), text)) || landed(before.dom, boxText(target.box), text))) ok = "landed";
        try { target.group.emitter.emit("TEXTAREA_FOCUS"); } catch (error) { /* focus below */ }
        if (!target.box.contains(document.activeElement)) { try { target.box.focus(); } catch (error) { /* ignore */ } }
        if (ok === "landed") return true;
        this.later(() => {
            const nowModel = editor ? editorText(editor) : null;
            const nowDom = boxText(target.box);
            const took = ok && ((editor && landed(before.model, nowModel, text)) || landed(before.dom, nowDom, text));
            if (!took) {
                const stillEmpty = !((nowModel || "") || (nowDom || "")).length;
                if (stillEmpty) this.fallbackCopy(text, "Could not fill the message box");
                else toast('Could not insert "' + text + '"', "warning");
            }
        }, 400);
        return ok;
    }

    insertCompact() {
        const cid = this.currentChannelId();
        const conv = cid ? this.byId.get(cid) : null;
        return this.insertIntoBox(compactPhraseFor(conv), {mode: "slash"});
    }

    fallbackCopy(text, why) {
        const copied = copyText(text);
        toast(why + (copied ? ', so "' + text + '" is on your clipboard' : ""), copied ? "info" : "error");
    }

    // ---- actions & events ------------------------------------------------------------------
    jumpTo(channelId) {
        const conv = this.byId.get(String(channelId));
        if (!conv) return false;
        const guildId = this.resolveGuildId(conv);
        if (!guildId) {
            toast("Cannot jump to " + rowLabel(conv) + ": Discord does not have this channel (not loaded yet, or deleted)", "warning");
            return false;
        }
        const go = this.navFn();
        if (!go) {
            toast("Discord changed; this button can't work right now", "error");
            return false;
        }
        try {
            go("/channels/" + guildId + "/" + conv.channel_id);
            if (conv.status === "your-turn") { this.noteSeen(conv.channel_id); this.renderPanel(); }
            this.later(() => this.scrollSidebarToChannel(conv.channel_id), 90);
            return true;
        } catch (error) {
            toast("Could not open " + rowLabel(conv), "error");
            return false;
        }
    }

    jumpNextNewReply() {
        const now = Date.now();
        const m = this.model(now);
        const list = m.newReplyAll.filter(c => !!this.resolveGuildId(c));
        if (!list.length) {
            toast("No new replies", "info");
            return false;
        }
        const curId = this.currentChannelId();
        let idx = list.findIndex(c => c.channel_id === curId);
        if (idx < 0 && this.lastJumpTargetId && (now - this.lastJumpAt < 1500)) {
            idx = list.findIndex(c => c.channel_id === this.lastJumpTargetId);
        }
        const target = idx >= 0 ? list[(idx + 1) % list.length] : list[0];
        this.lastJumpTargetId = target.channel_id;
        this.lastJumpAt = now;
        return this.jumpTo(target.channel_id);
    }

    toggleFold(key) {
        this.state.folds[key] = !this.folded(key);
        this.save();
        this.renderPanel();
    }

    toggleCollapsed() {
        const hadFocus = this.root && this.root.contains(document.activeElement);
        this.state.collapsed = !this.state.collapsed;
        this.toggledAt = performance.now();
        this.save();
        this.panelKey = null;
        this.renderPanel();
        if (hadFocus && this.root) {
            const target = this.root.querySelector(this.state.collapsed ? ".ap-orb" : ".ap-toggle");
            if (target) target.focus();
        }
        if (!this.state.collapsed) this.grow();
        if (this.whereEl) this.positionWhereCard();
    }

    grow() {
        if (!this.root || !this.root.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        this.root.animate([{opacity: 0.35, transform: "scale(0.92)"}, {opacity: 1, transform: "none"}], {duration: 140, easing: "ease-out"});
    }

    toggleMode() {
        this.state.mode = this.state.mode === "attached" ? "float" : "attached";
        this.save();
        this.panelKey = null;
        this.renderPanel();
        this.updateCovered();
        if (this.whereEl) this.positionWhereCard();
        this.syncToastOffset();
    }

    onClick(event) {
        const target = event.target.closest && event.target.closest("[data-act]");
        if (!target || !this.root.contains(target)) {
            if (this.root.classList.contains("dk-tab") && event.target.closest && event.target.closest(".ap-header") && !event.target.closest("button")) {
                if (this._dragMoved) { this._dragMoved = false; return; }
                this.toggledAt = performance.now();
                dkDock().open("agents");
            }
            return;
        }
        const act = target.getAttribute("data-act");
        if (act === "collapse") this.toggleCollapsed();
        else if (act === "mode") this.toggleMode();
        else if (act === "col") dkDock().toggleColumn("agents");
        else if (act === "fold") this.toggleFold(target.getAttribute("data-fold"));
        else if (act === "jump") this.jumpTo(target.getAttribute("data-id"));
        else if (act === "snooze") { event.stopPropagation(); this.snooze(target.getAttribute("data-id")); }
        else if (act === "unhide-all") this.unhideAll();
        else if (act === "clear-filter") {
            this.filterText = "";
            this.renderPanel();
            if (this.expandedShell) this.expandedShell.filterInput.focus();
        }
        else if (act === "toggle-strip") {
            this.state.showStrip = !this.state.showStrip;
            this.save();
            this.renderAll();
        }
        else if (act === "toggle-badge") {
            this.state.showBadge = !this.state.showBadge;
            this.save();
            this.renderPanel();
        }
        else if (act === "toggle-dots") {
            this.state.showDots = !this.state.showDots;
            this.save();
            this.updateDotsStyle();
            this.renderPanel();
        }
        else if (act === "toggle-alerts") {
            this.state.showAlerts = !this.state.showAlerts;
            if (!this.state.showAlerts) this.hiddenFinished = [];
            this.save();
            this.renderPanel();
        }
        else if (act === "toggle-cmdbar") {
            this.state.showCommandBar = !this.state.showCommandBar;
            if (!this.state.showCommandBar) this.closeCommandPopovers();
            this.save();
            this.renderAll();
        }
    }

    onInput(event) {
        if (event.target && event.target.classList.contains("ap-filter")) {
            this.filterText = event.target.value;
            this.renderPanel();
        }
    }

    onKey(event) {
        const target = event.target;
        if ((event.key === "Enter" || event.key === " ") && target.classList.contains("ap-header") && this.root.classList.contains("dk-tab")) {
            event.preventDefault();
            this.toggledAt = performance.now();
            dkDock().open("agents");
            return;
        }
        if ((event.key === "Enter" || event.key === " ") && target.getAttribute("role") === "button" && target.hasAttribute("data-act")) {
            event.preventDefault();
            target.click();
            return;
        }
        if (event.key === "Escape" && !this.state.collapsed) {
            event.preventDefault();
            if (target.classList.contains("ap-filter") && this.filterText) {
                this.filterText = "";
                this.renderPanel();
                return;
            }
            this.toggleCollapsed();
            return;
        }
        if (target.classList.contains("ap-header") && event.key.startsWith("Arrow")) {
            if (this.state.mode === "attached") return;
            event.preventDefault();
            const step = event.shiftKey ? 64 : 16;
            const box = this.root.getBoundingClientRect();
            const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
            const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
            this.moveTo(box.left + dx, box.top + dy);
            this.save();
        }
    }

    onMouseDown(event) {
        if (event.button !== 0) return;
        if (event.target.closest(".ap-grip")) return this.startResize(event);
        if (event.target.closest(".ap-header") && !event.target.closest("button")) return this.startDrag(event);
    }

    // ---- W3b Must-Fix 1: lightweight layer observer (direct children only, RAF-throttled, paused when hidden, prunes removed nodes) ----
    observeLayers() {
        if (!this.layerObserver) return;
        let stale = false;
        for (const node of this.observedLayers) {
            if (!node.isConnected) { stale = true; break; }
        }
        if (stale) {
            this.layerObserver.disconnect();
            this.observedLayers.clear();
        }
        const add = (node, opts) => {
            if (!node || this.observedLayers.has(node)) return;
            this.observedLayers.add(node);
            try { this.layerObserver.observe(node, opts); } catch (error) { /* ignore */ }
        };
        for (const node of document.querySelectorAll(DOM.layers)) add(node, {childList: true});
        const baseLayer = document.querySelector('[class*="baseLayer_"]') || document.querySelector(DOM.layers + " > " + DOM.layer);
        if (baseLayer) add(baseLayer, {attributes: true, attributeFilter: ["aria-hidden", "style"]});
        for (const node of document.querySelectorAll(DOM.layerContainer)) add(node, {childList: true});
    }

    scheduleCovered() {
        if (!this.root || document.hidden || this.coveredRaf) return;
        this.coveredRaf = requestAnimationFrame(() => {
            this.coveredRaf = 0;
            if (this.root && !document.hidden) this.updateCovered();
        });
    }

    isCoveredByDiscord(opts) {
        // 1. Settings or full-screen app layer covering Discord's base layer (same approach as PinnedChannels.covered()).
        const baseLayer = document.querySelector('[class*="baseLayer_"]')
            || document.querySelector(DOM.layers + " > " + DOM.layer);
        if (baseLayer) {
            if (baseLayer.getAttribute("aria-hidden") === "true") return true;
            const style = getComputedStyle(baseLayer);
            if (style.visibility === "hidden" || style.display === "none") return true;
            if (baseLayer.parentElement) {
                for (const sib of baseLayer.parentElement.children) {
                    if (sib === baseLayer || !sib.matches || !sib.matches(DOM.layer)) continue;
                    if (sib.getAttribute("aria-hidden") === "true") continue;
                    const cs = getComputedStyle(sib);
                    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
                    const r = sib.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) return true;
                }
            }
        }
        // While attached inside baseLayer_, stacking handles modals above the column; keep modal hiding when fallen back to body.
        const includeModals = opts && opts.includeModals;
        const attachedInBaseLayer = !this.state.collapsed && this.state.mode === "attached"
            && !!(this.root && this.root.closest && this.root.closest('[class*="baseLayer_"]'));
        if (!includeModals && attachedInBaseLayer) return false;
        // 2. Open modal backdrop, dialog, or image viewer scoped strictly to Discord's layerContainers.
        for (const lc of document.querySelectorAll(DOM.layerContainer)) {
            if (!lc.childElementCount) continue;
            const overlays = lc.querySelectorAll('[class*="backdrop_"], [role="dialog"][aria-modal="true"], [class*="imageModal"], [class*="carouselModal"]');
            for (const node of overlays) {
                if ((this.root && this.root.contains(node)) || (this.navCard && this.navCard.contains(node)) || (this.toastBox && this.toastBox.contains(node))) continue;
                if (node.getAttribute("aria-hidden") === "true") continue;
                const cs = getComputedStyle(node);
                if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
                const r = node.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) return true;
            }
        }
        return false;
    }

    updateCovered() {
        if (!this.root || document.hidden) return;
        this.coveredChecks++;
        const hidden = this.isCoveredByDiscord();
        if (this.root.classList.contains("ap-covered") !== hidden) {
            this.root.classList.toggle("ap-covered", hidden);
        }
        const overlayHidden = hidden || this.isCoveredByDiscord({includeModals: true});
        if (this.whereEl && this.whereEl.classList.contains("ap-covered") !== overlayHidden) {
            this.whereEl.classList.toggle("ap-covered", overlayHidden);
        }
        if (overlayHidden) {
            this.hideNavCard();
            this.closeCommandPopovers();
        }
    }

    // ---- drag, resize & dock placement -----------------------------------------------------
    schedulePlace() {
        if (this.raf) return;
        this.raf = requestAnimationFrame(() => { this.raf = 0; if (this.root) { this.updateCovered(); this.place(); this.fitStrip(); if (this.whereEl) this.positionWhereCard(); } });
    }

    moveTo(left, top) {
        const width = this.root.offsetWidth, height = this.root.offsetHeight;
        left = clamp(left, MARGIN, window.innerWidth - width - MARGIN);
        top = clamp(top, MARGIN, window.innerHeight - height - MARGIN);
        this.state.y = Math.round(top);
        if (left + width / 2 > window.innerWidth / 2) { this.state.right = Math.round(window.innerWidth - left - width); this.state.x = null; }
        else { this.state.x = Math.round(left); this.state.right = null; }
        this.place();
    }

    startDrag(event) {
        const box = this.root.getBoundingClientRect();
        let offX = event.clientX - box.left;
        const offY = event.clientY - box.top;
        const startX = event.clientX, startY = event.clientY;
        const prevPos = {x: this.state.x, right: this.state.right, y: this.state.y};
        const tearX = box.left - 24;
        let moved = false, zoneTimer = 0, armed = false, pendingSlot = null;
        this._dragMoved = false;
        const clearZone = () => {
            if (zoneTimer) { clearTimeout(zoneTimer); zoneTimer = 0; }
            pendingSlot = null;
            if (armed) { armed = false; if (window.__dcDock) dkDock().hint(false); }
        };
        this.track(e => {
            if (!moved && Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) < 4) return;
            this._dragMoved = true;
            if (this.state.mode === "attached") {
                if (e.clientX > tearX) return;
                this.state.mode = "float";
                this.panelKey = null;
                this.renderPanel();
                offX = Math.min(offX, Math.max(24, this.root.offsetWidth - 24));
            }
            moved = true;
            this.root.classList.add("ap-dragging");
            this.moveTo(e.clientX - offX, e.clientY - offY);
            const zone = dkDock().dropZone(e.clientX);
            if (zone) {
                if (pendingSlot !== zone) {
                    clearZone();
                    pendingSlot = zone;
                    zoneTimer = setTimeout(() => {
                        zoneTimer = 0;
                        if (!this.root || !this.cleanupPointer) return;
                        armed = true;
                        dkDock().hint(true, pendingSlot);
                    }, 300);
                }
            } else {
                clearZone();
            }
        }, () => {
            const shouldAttach = moved && armed;
            const dropSlot = shouldAttach ? pendingSlot : null;
            clearZone();
            this.root.classList.remove("ap-dragging");
            if (!moved) return;
            if (shouldAttach) {
                this.state.x = prevPos.x; this.state.right = prevPos.right; this.state.y = prevPos.y;
                this.state.mode = "attached";
                this._dropSlot = dropSlot;
                this.save();
                this.panelKey = null;
                this.renderPanel();
            } else {
                this.save();
            }
        });
        const origCleanup = this.cleanupPointer;
        this.cleanupPointer = () => { clearZone(); if (origCleanup) origCleanup(); };
    }

    startResize(event) {
        if (this.state.mode === "attached") return;
        const box = this.root.getBoundingClientRect();
        const startX = event.clientX, startY = event.clientY;
        let moved = false;
        this.track(e => {
            if (!moved) { this.state.x = Math.round(box.left); this.state.right = null; moved = true; }
            this.state.w = Math.round(box.width + e.clientX - startX);
            this.state.h = Math.round(box.height + e.clientY - startY);
            this.place();
        }, () => {
            if (!moved) return;
            const now = this.root.getBoundingClientRect();
            this.state.w = Math.round(now.width); this.state.h = Math.round(now.height);
            this.moveTo(now.left, now.top);
            this.save();
        });
        event.preventDefault();
    }

    track(move, done) {
        const up = () => { cleanup(); done(); };
        const cleanup = () => {
            document.removeEventListener("mousemove", move);
            document.removeEventListener("mouseup", up);
            window.removeEventListener("blur", up);
            this.cleanupPointer = null;
        };
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", up);
        window.addEventListener("blur", up);
        this.cleanupPointer = cleanup;
    }

    place() {
        const root = this.root, W = window.innerWidth, H = window.innerHeight;
        if (this.state.collapsed) {
            if (window.__dcDock) { const dock = dkDock(); if (dock.has("agents")) dock.detach("agents"); }
            root.classList.remove("ap-attached");
            root.classList.remove("ap-sized");
            this.fitStrip();
            this.syncToastOffset();
            return this.placeDocked(W, H);
        }
        if (this.state.mode === "attached") {
            if (this.dockHeader) this.observeDock(null);
            root.classList.add("ap-attached");
            root.classList.add("ap-sized");
            for (const prop of ["left", "top", "right", "width", "height", "maxWidth", "maxHeight"]) {
                if (root.style[prop]) root.style[prop] = "";
            }
            const dropSlot = this._dropSlot || undefined;
            this._dropSlot = null;
            dkDock().attach("agents", {el: root, order: 40, flex: "1 1 0", minH: 180, restore: !!this._dkStart, slot: dropSlot});
            this.updateCovered();
            this.fitStrip();
            if (this.whereEl) this.positionWhereCard();
            this.syncToastOffset();
            return;
        }
        if (window.__dcDock) { const dock = dkDock(); if (dock.has("agents")) dock.detach("agents"); }
        root.classList.remove("ap-attached");
        if (this.dockHeader) this.observeDock(null);
        root.style.maxWidth = Math.max(MIN_W, W - 2 * MARGIN) + "px";
        root.style.maxHeight = Math.max(120, H - 2 * MARGIN) + "px";
        root.style.width = this.state.w ? clamp(this.state.w, MIN_W, W - 2 * MARGIN) + "px" : "";
        root.style.height = this.state.h ? clamp(this.state.h, MIN_H, H - 2 * MARGIN) + "px" : "";
        root.classList.toggle("ap-sized", !!this.state.h); // a user-set height lets the list fill it, so the footer stays at the bottom
        const width = root.offsetWidth || DEFAULT_W, height = root.offsetHeight || 260;
        let x = this.state.right !== null && this.state.right !== undefined ? W - width - this.state.right
            : this.state.x !== null && this.state.x !== undefined ? this.state.x : W - width - DEFAULT_RIGHT;
        x = clamp(x, MARGIN, W - width - MARGIN);
        const y = clamp(typeof this.state.y === "number" ? this.state.y : DEFAULT_Y, MARGIN, H - height - MARGIN);
        const left = x + "px", top = y + "px";
        if (root.style.left !== left) root.style.left = left;
        if (root.style.top !== top) root.style.top = top;
        this.fitStrip();
        if (this.whereEl) this.positionWhereCard();
        this.syncToastOffset();
    }

    placeDocked(W, H) {
        const root = this.root;
        for (const prop of ["maxWidth", "maxHeight", "width", "height"]) if (root.style[prop]) root.style[prop] = "";
        const spot = this.dockSpot(W, H);
        const left = spot.x + "px", top = spot.y + "px";
        if (root.style.left !== left) root.style.left = left;
        if (root.style.top !== top) root.style.top = top;
        this.placeCard(spot.x, spot.y, W, H);
    }

    dockSpot(W, H) {
        const others = (document.querySelector(".dc-root") ? 1 : 0)
            + (document.querySelector(".hp-root") ? 1 : 0)
            + (document.querySelector(".up-root") ? 1 : 0);
        if (document.documentElement.hasAttribute("data-cv-nosidebar")) {
            return {x: BAR_X + BAR_STEP * others, y: BAR_Y};
        }
        const header = document.querySelector('div[class*="sidebar_"] header[class*="header_"]');
        this.observeDock(header);
        let spot = null;
        const box = header ? header.getBoundingClientRect() : null;
        if (box && box.width > 0 && box.height > 0) {
            const invite = header.querySelector('[class*="inviteButton_"]');
            const ib = invite ? invite.getBoundingClientRect() : null;
            const right = ib && ib.width > 0 ? ib.left - DOCK_GAP : box.right - DOCK_GAP;
            spot = {
                x: Math.round(right - DOCK_SIZE - others * (DOCK_SIZE + DOCK_GAP)),
                y: Math.round(box.top + (box.height - DOCK_SIZE) / 2),
            };
            const known = this.state.dock;
            if (!known || known.x !== spot.x || known.y !== spot.y) { this.state.dock = spot; this.saveSoon(); }
        } else {
            const known = this.state.dock;
            spot = known && typeof known.x === "number" && typeof known.y === "number" ? known : DEFAULT_DOCK;
        }
        return {x: clamp(spot.x, 0, Math.max(0, W - DOCK_SIZE)), y: clamp(spot.y, 0, Math.max(0, H - DOCK_SIZE))};
    }

    observeDock(header) {
        if (header === this.dockHeader) return;
        this.dockHeader = header;
        if (!this.dockObserver) return;
        this.dockObserver.disconnect();
        if (!header) return;
        this.dockObserver.observe(header);
        const sidebar = header.closest('div[class*="sidebar_"]');
        if (sidebar) this.dockObserver.observe(sidebar);
    }

    watchDock() {
        if (!this.root || !this.state.collapsed || document.hidden) return;
        const spot = this.dockSpot(window.innerWidth, window.innerHeight);
        if (this.root.style.left !== spot.x + "px" || this.root.style.top !== spot.y + "px") this.place();
    }

    placeCard(x, y, W, H) {
        const root = this.root, card = root.querySelector(".ap-card");
        if (!card) return;
        const cw = card.offsetWidth, ch = card.offsetHeight, size = root.offsetWidth || DOCK_SIZE;
        const above = y + size + CARD_GAP + ch > H - MARGIN && y - CARD_GAP - ch >= MARGIN;
        const left = clamp(x + size / 2 - cw / 2, MARGIN, W - cw - MARGIN);
        const top = above ? y - CARD_GAP - ch : clamp(y + size + CARD_GAP, MARGIN, H - ch - MARGIN);
        setVar(root, "--ap-card-x", Math.round(left - x) + "px");
        setVar(root, "--ap-card-y", Math.round(top - y) + "px");
        if (root.classList.contains("ap-card-above") !== above) root.classList.toggle("ap-card-above", above);
    }

    // ---- W2: Status everywhere (generated <style id="ccdm-dots">, sidebar hover, self-check, alerts) ----

    // Maps a thread conversation to its dot kind: working | problem | new-reply | read-turn | paused | no-session.
    // Finding 1: operator-stopped threads and failed threads > 3 days old are never "problem" dots.
    dotKindFor(c, now) {
        if (c.status === "working") return "working";
        if (isProblem(c, now)) return "problem";
        if (c.status === "your-turn") {
            if (!isOldThread(c, now) && this.isUnread(c.channel_id)) return "new-reply";
            return "read-turn";
        }
        if (c.status === "paused") return "paused";
        return "no-session";
    }

    // W3b Must-Fix 2: mount fixed base dot rules & @keyframes ONCE so rewrites never restart pulse animations
    // and never emit per-id [class*=...] selectors.
    ensureDotsBaseStyle() {
        if (this.dotsBaseStyleEl && this.dotsBaseStyleEl.isConnected) return;
        let node = document.getElementById(DOTS_BASE_STYLE_ID);
        if (!node) {
            node = document.createElement("style");
            node.id = DOTS_BASE_STYLE_ID;
            document.head.appendChild(node);
        }
        if (node.textContent !== DOTS_BASE_CSS) node.textContent = DOTS_BASE_CSS;
        this.dotsBaseStyleEl = node;
    }

    // Regenerates <style id="ccdm-dots"> (custom properties only!) ONLY when the generated text actually changed and while visible.
    updateDotsStyle() {
        if (!this.root || document.hidden) return;
        if (!this.state.showDots) {
            if (this.dotsStyleEl) { this.dotsStyleEl.remove(); this.dotsStyleEl = null; }
            if (this.dotsBaseStyleEl) { this.dotsBaseStyleEl.remove(); this.dotsBaseStyleEl = null; }
            const d1 = document.getElementById(DOTS_STYLE_ID); if (d1) d1.remove();
            const d2 = document.getElementById(DOTS_BASE_STYLE_ID); if (d2) d2.remove();
            this.dotsCssKey = null;
            return;
        }
        this.ensureDotsBaseStyle();
        const now = Date.now();
        const threads = this.conversations.filter(c => c.kind === "thread" && /^\d+$/.test(String(c.channel_id)));
        const entries = [];
        const parentBest = new Map(); // parentId -> {kind, rank}
        const workingTags = [];       // [id, "12m"]

        for (const c of threads) {
            const id = String(c.channel_id);
            const kind = this.dotKindFor(c, now);
            entries.push([id, kind]);
            if (kind === "working") {
                const ref = c.working_since || c.last_owner_activity_at;
                const tag = ref ? compactMin(now - Date.parse(ref)) : "";
                if (tag) workingTags.push([id, tag]);
            }
            const pid = c.parent_channel_id && /^\d+$/.test(String(c.parent_channel_id)) ? String(c.parent_channel_id) : null;
            if (pid) {
                const rank = DOT_LOUDNESS[kind] !== undefined ? DOT_LOUDNESS[kind] : 0;
                const prev = parentBest.get(pid);
                if (!prev || rank > prev.rank) parentBest.set(pid, {kind, rank});
            }
        }

        // Finding 12: parent channel shows loudest child dot ONLY when it has no own thread dot
        // AND none of its thread rows is currently visible in the sidebar (checked once/min in runSelfCheck).
        const threadIds = new Set(entries.map(e => e[0]));
        const parentEntries = [];
        for (const [pid, info] of parentBest) {
            if (!threadIds.has(pid) && !this.visibleThreadParents.has(pid)) parentEntries.push([pid, info.kind]);
        }
        parentEntries.sort((a, b) => a[0].localeCompare(b[0]));

        const css = buildDotsCss(entries.concat(parentEntries), workingTags);
        if (css === this.dotsCssKey && this.dotsStyleEl && this.dotsStyleEl.isConnected) return;
        this.dotsCssKey = css;

        if (!this.dotsStyleEl || !this.dotsStyleEl.isConnected) {
            let node = document.getElementById(DOTS_STYLE_ID);
            if (!node) {
                node = document.createElement("style");
                node.id = DOTS_STYLE_ID;
                document.head.appendChild(node);
            }
            this.dotsStyleEl = node;
        }
        if (this.dotsStyleEl.textContent !== css) {
            this.dotsStyleEl.textContent = css;
            this.dotsWrites++;
        }
    }

    // Once-a-minute self-check while visible:
    // 1. Track which parent channels currently have visible thread rows in the sidebar (Finding 12).
    // 2. If the open guild has CCDM threads but 0 matching data-list-item-id rows exist, warn in the panel footer.
    runSelfCheck(now) {
        this.lastSelfCheck = now;
        if (document.hidden || document.documentElement.hasAttribute("data-cv-nosidebar")) return;

        const nextVisibleParents = new Set();
        for (const c of this.conversations) {
            if (c.kind !== "thread") continue;
            const cid = String(c.channel_id);
            const pid = c.parent_channel_id ? String(c.parent_channel_id) : null;
            if (!pid || nextVisibleParents.has(pid)) continue;
            if (/^\d+$/.test(cid) && document.querySelector('[data-list-item-id="channels___' + cid + '"]')) {
                nextVisibleParents.add(pid);
            }
        }
        const parentsChanged = nextVisibleParents.size !== this.visibleThreadParents.size ||
            [...nextVisibleParents].some(p => !this.visibleThreadParents.has(p));
        this.visibleThreadParents = nextVisibleParents;
        if (parentsChanged) this.updateDotsStyle();

        const openGuild = this.currentGuildId();
        if (!openGuild) { this.setDotsWarning(null); return; }
        const ids = new Set();
        for (const c of this.conversations) {
            if (c.kind !== "thread") continue;
            if (this.resolveGuildId(c) !== openGuild) continue;
            if (/^\d+$/.test(String(c.channel_id))) ids.add(String(c.channel_id));
            if (c.parent_channel_id && /^\d+$/.test(String(c.parent_channel_id))) ids.add(String(c.parent_channel_id));
        }
        if (!ids.size) { this.setDotsWarning(null); return; }
        let matched = 0;
        for (const id of ids) {
            if (document.querySelector('[data-list-item-id="channels___' + id + '"]')) { matched++; break; }
        }
        this.setDotsWarning(matched === 0 ? "Dots: Discord's channel list changed, dots are off" : null);
    }

    setDotsWarning(msg) {
        if (this.dotsWarning === msg) return;
        this.dotsWarning = msg;
        this.panelKey = null;
        this.renderPanel();
    }

    // Delegated hover card on the guild sidebar <nav> element (never on document).
    bindNavHover() {
        const nav = document.querySelector('div[class*="sidebar_"] nav') || document.querySelector('nav[aria-label*="Channels"]');
        if (nav === this.navEl) return;
        this.unbindNavHover();
        if (!nav) return;
        this.navEl = nav;
        nav.addEventListener("mouseover", this.onNavOver);
        nav.addEventListener("mouseout", this.onNavOut);
        nav.addEventListener("scroll", this.onNavScroll, {passive: true, capture: true});
    }

    unbindNavHover() {
        if (!this.navEl) return;
        this.navEl.removeEventListener("mouseover", this.onNavOver);
        this.navEl.removeEventListener("mouseout", this.onNavOut);
        this.navEl.removeEventListener("scroll", this.onNavScroll, true);
        this.navEl = null;
        this.hideNavCard();
    }

    navMouseOver(event) {
        const now = performance.now();
        const item = event.target && event.target.closest && event.target.closest('[data-list-item-id^="channels___"]');
        if (!item) { this.hideNavCard(); return; }
        const m = /^channels___(\d+)$/.exec(item.getAttribute("data-list-item-id") || "");
        if (!m) { this.hideNavCard(); return; }
        const id = m[1];
        if (id === this.navHoverId && this.navCard && this.navCard.classList.contains("ap-on")) return;
        if (now - this.navHoverAt < HOVER_THROTTLE_MS && id === this.navHoverId) return;
        this.navHoverAt = now;
        this.showNavCard(id, item);
    }

    navMouseOut(event) {
        const related = event.relatedTarget;
        if (related && this.navEl && this.navEl.contains(related)) {
            const item = related.closest && related.closest('[data-list-item-id^="channels___"]');
            const m = item && /^channels___(\d+)$/.exec(item.getAttribute("data-list-item-id") || "");
            if (m && m[1] === this.navHoverId) return;
        }
        this.hideNavCard();
    }

    showNavCard(id, anchor) {
        const conv = this.byId.get(id);
        const now = Date.now();
        let children = null;
        if (!conv || conv.kind !== "thread") {
            children = this.conversations.filter(c => c.kind === "thread" && String(c.parent_channel_id) === id);
            if (!children.length) { this.hideNavCard(); return; }
        }
        this.navHoverId = id;
        if (!this.navCard) {
            this.navCard = el("div", "ap-nav-card");
            this.navCard.setAttribute("aria-hidden", "true");
            document.body.appendChild(this.navCard);
        }
        const card = this.navCard;
        card.textContent = "";

        if (conv && conv.kind === "thread") {
            const kind = this.dotKindFor(conv, now);
            const head = el("div", "ap-nc-head");
            head.append(el("span", "ap-nc-dot ap-nc-" + kind), el("span", "ap-nc-title", rowLabel(conv)));
            card.appendChild(head);
            card.appendChild(el("div", "ap-nc-status", statusWord(conv, now)));
            const metaParts = [];
            const fullM = fullModelLabel(conv);
            if (fullM) metaParts.push(fullM);
            if (typeof conv.context_pct === "number" && isFinite(conv.context_pct)) metaParts.push("Context " + Math.round(conv.context_pct) + "%");
            if (metaParts.length) card.appendChild(el("div", "ap-nc-meta", metaParts.join(" · ")));
            if (conv.stop_reason) card.appendChild(el("div", "ap-nc-note", stopReasonText(conv.stop_reason)));
        } else {
            // Parent channel summary of its child threads
            const counts = {problem: 0, working: 0, "new-reply": 0, "read-turn": 0};
            let loudest = "no-session", bestRank = -1;
            for (const ch of children) {
                const k = this.dotKindFor(ch, now);
                if (k in counts) counts[k]++;
                const r = DOT_LOUDNESS[k] !== undefined ? DOT_LOUDNESS[k] : 0;
                if (r > bestRank) { bestRank = r; loudest = k; }
            }
            const head = el("div", "ap-nc-head");
            head.append(el("span", "ap-nc-dot ap-nc-" + loudest), el("span", "ap-nc-title", children[0].project + " (" + children.length + " threads)"));
            card.appendChild(head);
            const summary = [];
            if (counts.problem) summary.push(counts.problem + " problem" + (counts.problem === 1 ? "" : "s"));
            if (counts.working) summary.push(counts.working + " working");
            if (counts["new-reply"]) summary.push(counts["new-reply"] + " new reply");
            if (counts["read-turn"]) summary.push(counts["read-turn"] + " your turn (seen)");
            card.appendChild(el("div", "ap-nc-status", summary.join(" · ") || "All quiet"));
        }

        card.classList.add("ap-on");
        const r = anchor.getBoundingClientRect();
        const cw = card.offsetWidth || 240, ch = card.offsetHeight || 64;
        const left = clamp(r.right + 10, MARGIN, window.innerWidth - cw - MARGIN);
        const top = clamp(r.top + r.height / 2 - ch / 2, MARGIN, window.innerHeight - ch - MARGIN);
        card.style.left = Math.round(left) + "px";
        card.style.top = Math.round(top) + "px";
    }

    hideNavCard() {
        this.navHoverId = null;
        if (this.navCard) this.navCard.classList.remove("ap-on");
    }

    // ---- Finished-turn alerts (single clickable toast, burst summary, back-from-hidden summary) ----
    detectFinishedTransitions() {
        const nextMap = new Map();
        for (const c of this.conversations) {
            if (c.kind === "thread") nextMap.set(String(c.channel_id), c.status);
        }
        if (!this.statusesInitialized) {
            this.prevStatuses = nextMap;
            this.statusesInitialized = true;
            return;
        }

        const finished = [];
        for (const c of this.conversations) {
            if (c.kind !== "thread") continue;
            const id = String(c.channel_id);
            const prev = this.prevStatuses.get(id);
            const next = c.status;
            // Finding 1: operator-stopped threads are never a failure alert.
            if ((prev === "working" || prev === "stuck") && (next === "your-turn" || (next === "failed" && c.stop_reason !== "operator"))) {
                finished.push({id, name: c.name || c.project || id, project: c.project || "", outcome: next});
            }
        }
        this.prevStatuses = nextMap;

        if (!finished.length || !this.state.showAlerts) return;

        // While hidden (or arriving right on wake from hidden): queue for one "While you were away" summary.
        if (document.hidden || this.wasHidden) {
            const seen = new Set(this.hiddenFinished.map(x => x.id));
            for (const item of finished) {
                if (!seen.has(item.id)) { this.hiddenFinished.push(item); seen.add(item.id); }
            }
            return;
        }

        // Open-channel exception (Finding 12): skip if the owner is already looking at this thread in main chat OR an open side pane.
        const openIds = new Set();
        const openId = this.currentChannelId();
        if (openId) openIds.add(openId);
        for (const pane of document.querySelectorAll(".cp-root .cp-pane[data-cp-id]")) {
            const r = pane.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) openIds.add(String(pane.getAttribute("data-cp-id")));
        }
        const visibleEvents = finished.filter(item => !openIds.has(item.id));
        if (!visibleEvents.length) return;

        if (visibleEvents.length === 1) {
            const ev = visibleEvents[0];
            const isFail = ev.outcome === "failed";
            const text = isFail ? (ev.name + " failed") : (ev.name + " finished: your turn");
            this.showAlertToast(text, isFail ? "failed" : "finished", () => this.jumpTo(ev.id));
        } else {
            const doneCount = visibleEvents.filter(e => e.outcome === "your-turn").length;
            const failCount = visibleEvents.filter(e => e.outcome === "failed").length;
            const parts = [];
            if (doneCount) parts.push(doneCount + " finished");
            if (failCount) parts.push(failCount + " failed");
            this.showAlertToast(parts.join(", "), failCount ? "failed" : "finished", () => this.expandPanel());
        }
    }

    flushAwayAlerts() {
        if (document.hidden) return;
        const queued = this.hiddenFinished.slice();
        this.hiddenFinished = [];
        this.wasHidden = false;
        if (!queued.length || !this.state.showAlerts) return;
        const doneCount = queued.filter(e => e.outcome === "your-turn").length;
        const failCount = queued.filter(e => e.outcome === "failed").length;
        const parts = [];
        if (doneCount) parts.push(doneCount + " finished");
        if (failCount) parts.push(failCount + " failed");
        this.showAlertToast("While you were away: " + parts.join(", "), failCount ? "failed" : "finished", () => this.expandPanel());
    }

    expandPanel() {
        if (!this.root) return;
        if (this.state.collapsed) this.toggleCollapsed();
    }

    syncToastOffset() {
        if (!this.toastBox) return;
        this.toastBox.classList.toggle("ap-toasts-below-where", !!this.whereEl);
        const baseTop = this.headerBottom();
        this.toastBox.style.top = (this.whereEl ? baseTop + 58 : baseTop) + "px";
        const dkR = window.__dcDock ? dkDock().rect() : null;
        if (dkR && dkR.width > 0) {
            this.toastBox.style.right = Math.max(16, Math.round(window.innerWidth - dkR.left + 12)) + "px";
        } else {
            this.toastBox.style.right = "";
        }
    }

    showAlertToast(text, kind, onClick) {
        if (!this.root || document.hidden) return;
        if (!this.toastBox) {
            this.toastBox = el("div", "ap-toasts");
            this.toastBox.setAttribute("role", "status");
            this.toastBox.setAttribute("aria-live", "polite");
            document.body.appendChild(this.toastBox);
        }
        this.syncToastOffset();
        const item = el("div", "ap-toast ap-toast-" + (kind || "finished"));
        const btn = el("button", "ap-toast-btn");
        btn.type = "button";
        btn.append(el("span", "ap-toast-dot"), el("span", "ap-toast-text", text));
        btn.addEventListener("click", () => {
            item.remove();
            if (typeof onClick === "function") onClick();
        });
        const close = el("button", "ap-toast-x", "×");
        close.type = "button";
        close.setAttribute("aria-label", "Hide alert");
        close.title = "Hide";
        close.addEventListener("click", event => { event.stopPropagation(); item.remove(); });
        item.append(btn, close);
        this.toastBox.appendChild(item);
        this.later(() => { if (item.isConnected) item.remove(); }, TOAST_MS);
    }

    // ---- W3: Command bar above main chat's message box + CCDM "/" command builder -----------
    saveChips() {
        BdApi.Data.save("AgentsPanel", "chips", this.chipsData);
    }

    orderedChips() {
        const items = this.chipsData.items.slice();
        if (this.chipsData.sortByUsage) {
            items.sort((a, b) => (b.clicks || 0) - (a.clicks || 0));
        }
        return items;
    }

    chipTextFor(chip, conv) {
        if (chip.smart === "compact") return compactPhraseFor(conv);
        return String(chip.text || chip.label || "");
    }

    isCcdmChannel(cid) {
        return !!(cid && this.byId.has(String(cid)));
    }

    removeCommandBar() {
        if (this.cmdBar) { this.cmdBar.remove(); this.cmdBar = null; }
        this.cmdBarKey = null;
    }

    closeCommandPopovers() {
        if (this.builderEl) { this.builderEl.remove(); this.builderEl = null; }
        if (this.chipMenuEl) { this.chipMenuEl.remove(); this.chipMenuEl = null; }
        if (this.chipEditorEl) { this.chipEditorEl.remove(); this.chipEditorEl = null; }
    }

    renderCommandBar() {
        if (!this.root || document.hidden) return;
        if (!this.state.showCommandBar) {
            this.closeCommandPopovers();
            this.removeCommandBar();
            return;
        }
        const found = mainChatForm();
        if (!found) { this.removeCommandBar(); return; }

        const cid = this.currentChannelId();
        const conv = cid ? this.byId.get(cid) : null;
        const isCcdm = !!conv;
        const compactCmd = compactPhraseFor(conv);
        const collapsed = !!this.chipsData.collapsed;
        const chips = this.orderedChips();

        const key = JSON.stringify([
            collapsed, isCcdm, compactCmd, this.chipsData.sortByUsage,
            chips.map(c => [c.id, c.label, c.text, c.smart || "", c.clicks || 0]),
        ]);

        const alreadyMounted = this.cmdBar && this.cmdBar.parentNode === found.form && this.cmdBar.nextSibling === found.anchor;
        if (alreadyMounted && key === this.cmdBarKey) return;

        if (!this.cmdBar) {
            this.cmdBar = el("div", "ap-cmdbar");
            this.cmdBar.setAttribute("role", "toolbar");
            this.cmdBar.setAttribute("aria-label", "Quick command bar");
            // Finding 10: prevent chip mousedown from stealing focus out of Discord's message box.
            this.cmdBar.addEventListener("mousedown", event => {
                if (event.target.closest && event.target.closest(".ap-cb-chip")) event.preventDefault();
            });
            this.cmdBar.addEventListener("click", event => this.onCmdBarClick(event));
            this.cmdBar.addEventListener("contextmenu", event => this.onCmdBarContext(event));
        }

        if (key !== this.cmdBarKey) {
            this.cmdBarKey = key;
            this.cmdBarWrites++;
            this.cmdBar.textContent = "";
            this.cmdBar.classList.toggle("ap-cb-collapsed", collapsed);

            const toggle = el("button", "ap-cb-toggle", "⋯");
            toggle.type = "button";
            toggle.setAttribute("data-cb", "toggle");
            toggle.setAttribute("aria-expanded", String(!collapsed));
            toggle.setAttribute("aria-label", collapsed ? "Expand command bar" : "Collapse command bar");
            toggle.title = collapsed ? "Show command bar chips" : "Collapse command bar";
            this.cmdBar.appendChild(toggle);

            if (!collapsed) {
                const track = el("div", "ap-cb-track");
                for (const chip of chips) {
                    const text = this.chipTextFor(chip, conv);
                    const b = el("button", "ap-cb-chip" + (chip.smart ? " ap-cb-smart" : ""), chip.label);
                    b.type = "button";
                    b.setAttribute("data-cb", "chip");
                    b.setAttribute("data-chip-id", chip.id);
                    if (chip.smart) b.setAttribute("data-smart", chip.smart);
                    b.title = 'Insert "' + text + '" (main chat only · right-click to edit, move or delete)';
                    track.appendChild(b);
                }
                this.cmdBar.appendChild(track);

                const addBtn = el("button", "ap-cb-add", "+");
                addBtn.type = "button";
                addBtn.setAttribute("data-cb", "add");
                addBtn.setAttribute("aria-label", "Add chip from message box");
                addBtn.title = "Save current message box text as a chip";
                this.cmdBar.appendChild(addBtn);

                if (isCcdm) {
                    const slashBtn = el("button", "ap-cb-slash", "/");
                    slashBtn.type = "button";
                    slashBtn.setAttribute("data-cb", "builder");
                    slashBtn.setAttribute("aria-label", "CCDM command builder");
                    slashBtn.setAttribute("aria-expanded", String(!!this.builderEl));
                    slashBtn.title = "CCDM command builder (Cmd+Shift+; · inserts into main chat only)";
                    this.cmdBar.appendChild(slashBtn);
                }
            }
        }

        if (!alreadyMounted) {
            const scroller = found.main.querySelector('[class*="scroller_"]') || found.main;
            const atBottom = scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 6);
            found.form.insertBefore(this.cmdBar, found.anchor);
            if (atBottom && scroller) scroller.scrollTop = scroller.scrollHeight;
        }
    }

    onCmdBarClick(event) {
        const btn = event.target.closest && event.target.closest("[data-cb]");
        if (!btn || !this.cmdBar || !this.cmdBar.contains(btn)) return;
        event.preventDefault();
        event.stopPropagation();
        const act = btn.getAttribute("data-cb");
        if (act === "toggle") {
            this.chipsData.collapsed = !this.chipsData.collapsed;
            if (this.chipsData.collapsed) this.closeCommandPopovers();
            this.saveChips();
            this.renderCommandBar();
        } else if (act === "chip") {
            this.clickChip(btn.getAttribute("data-chip-id"));
        } else if (act === "add") {
            this.addChipFromBox();
        } else if (act === "builder") {
            if (this.builderEl) this.closeCommandPopovers();
            else this.openBuilder();
        }
    }

    clickChip(id) {
        const chip = this.chipsData.items.find(c => c.id === id);
        if (!chip) return;
        const cid = this.currentChannelId();
        const conv = cid ? this.byId.get(cid) : null;
        const text = this.chipTextFor(chip, conv);
        // W3b Finding 3: slash chips (and smart compact) must start the message, so refuse when a draft exists.
        const mode = (chip.smart === "compact" || text.trimStart().startsWith("/")) ? "slash" : "append";
        const ok = this.insertIntoBox(text, {mode});
        if (ok) {
            chip.clicks = (chip.clicks || 0) + 1;
            this.saveChips();
            if (this.chipsData.sortByUsage) this.renderCommandBar();
        }
    }

    addChipFromBox() {
        const target = mainChatBox();
        if (!target) { toast("No message box is open", "warning"); return false; }
        const editor = slateEditor(target.box);
        const raw = ((editor ? editorText(editor) : "") || boxText(target.box) || "").trim();
        if (!raw) {
            toast("Type something in the message box first to make a chip", "info");
            return false;
        }
        const label = raw.length > 36 ? raw.slice(0, 35).trimEnd() + "…" : raw;
        const id = "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
        this.chipsData.items.push({id, label, text: raw, clicks: 0});
        this.saveChips();
        this.renderCommandBar();
        toast('Saved chip "' + label + '"', "info");
        return true;
    }

    onCmdBarContext(event) {
        const btn = event.target.closest && event.target.closest(".ap-cb-chip");
        if (!btn || !this.cmdBar || !this.cmdBar.contains(btn)) return;
        event.preventDefault();
        event.stopPropagation();
        const id = btn.getAttribute("data-chip-id");
        this.openChipMenu(id, event.clientX, event.clientY, btn);
    }

    openChipMenu(chipId, clientX, clientY, anchorBtn) {
        this.closeCommandPopovers();
        const idx = this.chipsData.items.findIndex(c => c.id === chipId);
        if (idx < 0) return;
        const chip = this.chipsData.items[idx];
        const menu = el("div", "ap-cb-menu");
        menu.setAttribute("role", "menu");
        menu.setAttribute("data-chip-id", chipId);

        const addItem = (label, act, opts) => {
            const b = el("button", "ap-cbm-item" + (opts && opts.danger ? " ap-cbm-danger" : "") + (opts && opts.disabled ? " ap-cbm-dis" : ""), label);
            b.type = "button";
            b.setAttribute("role", "menuitem");
            b.setAttribute("data-mact", act);
            if (opts && opts.disabled) b.disabled = true;
            b.addEventListener("click", ev => {
                ev.preventDefault();
                ev.stopPropagation();
                if (b.disabled) return;
                this.runChipMenuAction(act, chipId, anchorBtn);
            });
            menu.appendChild(b);
        };

        addItem("Edit…", "edit");
        addItem("Move left", "left", {disabled: this.chipsData.sortByUsage || idx === 0});
        addItem("Move right", "right", {disabled: this.chipsData.sortByUsage || idx === this.chipsData.items.length - 1});
        addItem("Delete", "delete", {danger: true});
        menu.appendChild(el("div", "ap-cbm-sep"));
        addItem((this.chipsData.sortByUsage ? "✓ " : "") + "Sort by most used", "sort");
        addItem("Reset default chips", "reset");

        document.body.appendChild(menu);
        this.chipMenuEl = menu;
        const mw = menu.offsetWidth || 170, mh = menu.offsetHeight || 190;
        const left = clamp(clientX, MARGIN, window.innerWidth - mw - MARGIN);
        const top = clamp(clientY - mh - 4 < MARGIN ? clientY + 4 : clientY - mh - 4, MARGIN, window.innerHeight - mh - MARGIN);
        menu.style.left = Math.round(left) + "px";
        menu.style.top = Math.round(top) + "px";
    }

    runChipMenuAction(act, chipId, anchorBtn) {
        const idx = this.chipsData.items.findIndex(c => c.id === chipId);
        if (act === "edit" && idx >= 0) {
            this.openChipEditor(chipId, anchorBtn);
            return;
        }
        this.closeCommandPopovers();
        if (act === "left" && idx > 0) {
            const [item] = this.chipsData.items.splice(idx, 1);
            this.chipsData.items.splice(idx - 1, 0, item);
            this.saveChips();
            this.renderCommandBar();
        } else if (act === "right" && idx >= 0 && idx < this.chipsData.items.length - 1) {
            const [item] = this.chipsData.items.splice(idx, 1);
            this.chipsData.items.splice(idx + 1, 0, item);
            this.saveChips();
            this.renderCommandBar();
        } else if (act === "delete" && idx >= 0) {
            const [removed] = this.chipsData.items.splice(idx, 1);
            this.saveChips();
            this.renderCommandBar();
            toast('Deleted chip "' + removed.label + '"', "info");
        } else if (act === "sort") {
            this.chipsData.sortByUsage = !this.chipsData.sortByUsage;
            this.saveChips();
            this.renderCommandBar();
        } else if (act === "reset") {
            this.chipsData.items = DEFAULT_CHIPS.map(c => Object.assign({}, c));
            this.saveChips();
            this.renderCommandBar();
            toast("Default chips restored", "info");
        }
    }

    openChipEditor(chipId, anchorBtn) {
        this.closeCommandPopovers();
        const chip = this.chipsData.items.find(c => c.id === chipId);
        if (!chip) return;
        const box = el("div", "ap-cb-editor");
        box.setAttribute("role", "dialog");
        box.setAttribute("aria-label", "Edit chip");

        box.appendChild(el("div", "ap-cbe-title", "Edit chip"));
        const lblInput = el("input", "ap-cbe-in");
        lblInput.type = "text";
        lblInput.placeholder = "Chip label";
        lblInput.value = chip.label || "";
        lblInput.setAttribute("data-field", "label");

        const txtInput = el("input", "ap-cbe-in");
        txtInput.type = "text";
        txtInput.placeholder = chip.smart === "compact" ? "Leave blank for smart compact" : "Text to insert";
        txtInput.value = chip.text || "";
        txtInput.setAttribute("data-field", "text");

        const saveEdit = () => {
            const newLabel = lblInput.value.trim();
            const newText = txtInput.value.trim();
            if (!newLabel && !newText) return;
            chip.label = newLabel || newText;
            if (chip.smart === "compact" && !newText) {
                chip.text = null;
            } else {
                chip.smart = null;
                chip.text = newText || newLabel;
            }
            this.saveChips();
            this.closeCommandPopovers();
            this.renderCommandBar();
        };

        const onKey = ev => {
            if (ev.key === "Enter") { ev.preventDefault(); saveEdit(); }
            else if (ev.key === "Escape") { ev.preventDefault(); this.closeCommandPopovers(); }
        };
        lblInput.addEventListener("keydown", onKey);
        txtInput.addEventListener("keydown", onKey);

        const row = el("div", "ap-cbe-actions");
        const cancelBtn = el("button", "ap-cbe-btn", "Cancel");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", () => this.closeCommandPopovers());
        const saveBtn = el("button", "ap-cbe-btn ap-cbe-save", "Save");
        saveBtn.type = "button";
        saveBtn.addEventListener("click", saveEdit);
        row.append(cancelBtn, saveBtn);

        box.append(
            el("label", "ap-cbe-lbl", "Label"), lblInput,
            el("label", "ap-cbe-lbl", "Text"), txtInput,
            row
        );
        document.body.appendChild(box);
        this.chipEditorEl = box;

        const r = (anchorBtn && anchorBtn.isConnected ? anchorBtn : this.cmdBar).getBoundingClientRect();
        const bw = box.offsetWidth || 250, bh = box.offsetHeight || 160;
        box.style.left = Math.round(clamp(r.left, MARGIN, window.innerWidth - bw - MARGIN)) + "px";
        box.style.top = Math.round(clamp(r.top - bh - 8, MARGIN, window.innerHeight - bh - MARGIN)) + "px";
        lblInput.focus();
        lblInput.select();
    }

    // ---- "/" CCDM Command Builder (W3b Finding 4: preserves draft per channel until insert succeeds) ----
    openBuilder(tab) {
        if (!this.root || !this.state.showCommandBar || this.isCoveredByDiscord()) return false;
        const cid = this.currentChannelId();
        const conv = cid ? this.byId.get(cid) : null;
        if (!conv) return false;
        this.closeCommandPopovers();
        let entry = this.builderDrafts.get(cid);
        if (!entry) {
            entry = {
                tab: conv.kind === "channel" ? "new" : "change",
                change: {
                    provider: conv.provider || "",
                    account: conv.account || "",
                    model: conv.model || "",
                    effort: conv.effort || "",
                },
                newThread: {
                    name: "",
                    provider: "",
                    account: "",
                    model: "",
                    effort: "",
                    message: "",
                },
            };
            this.builderDrafts.set(cid, entry);
        }
        if (tab) entry.tab = tab;
        this.builderTab = entry.tab;
        this.builderDraft = entry;
        const pop = el("div", "ap-builder");
        pop.setAttribute("role", "dialog");
        pop.setAttribute("aria-label", "CCDM command builder");
        document.body.appendChild(pop);
        this.builderEl = pop;
        this.renderBuilder();
        this.repositionBuilder();
        return true;
    }

    clearBuilderDraft(cid) {
        if (cid) this.builderDrafts.delete(cid);
        this.builderDraft = null;
    }

    repositionBuilder() {
        if (!this.builderEl) return;
        const anchor = (this.cmdBar && this.cmdBar.isConnected && (this.cmdBar.querySelector(".ap-cb-slash") || this.cmdBar)) || null;
        const bw = this.builderEl.offsetWidth || 356, bh = this.builderEl.offsetHeight || 280;
        if (anchor) {
            const r = anchor.getBoundingClientRect();
            this.builderEl.style.left = Math.round(clamp(r.right - bw, MARGIN, window.innerWidth - bw - MARGIN)) + "px";
            this.builderEl.style.top = Math.round(clamp(r.top - bh - 8, MARGIN, window.innerHeight - bh - MARGIN)) + "px";
        } else {
            this.builderEl.style.left = Math.round(clamp((window.innerWidth - bw) / 2, MARGIN, window.innerWidth - bw - MARGIN)) + "px";
            this.builderEl.style.top = Math.round(clamp(window.innerHeight - bh - 90, MARGIN, window.innerHeight - bh - MARGIN)) + "px";
        }
    }

    renderBuilder() {
        if (!this.builderEl) return;
        const cid = this.currentChannelId();
        const conv = cid ? this.byId.get(cid) : null;
        if (!conv) { this.closeCommandPopovers(); return; }
        const choices = (window.__ccdmAgentState && window.__ccdmAgentState.choices) || (this.data && this.data.choices) || {};
        const pop = this.builderEl;
        pop.textContent = "";

        const head = el("div", "ap-b-head");
        head.appendChild(el("span", "ap-b-title", "CCDM command"));
        head.appendChild(el("span", "ap-b-scope", "Main chat only · never sends"));
        const closeBtn = el("button", "ap-b-x", "×");
        closeBtn.type = "button";
        closeBtn.setAttribute("aria-label", "Close command builder");
        closeBtn.addEventListener("click", () => this.closeCommandPopovers());
        head.appendChild(closeBtn);
        pop.appendChild(head);

        const tabs = el("div", "ap-b-tabs");
        const tabDefs = [
            ["change", "Change thread"],
            ["new", "New thread"],
            ["restart", "Restart · Start over"],
            ["close", "Close"],
        ];
        for (const [key, label] of tabDefs) {
            const t = el("button", "ap-b-tab" + (this.builderTab === key ? " ap-on" : "") + (key === "close" ? " ap-b-tab-red" : ""), label);
            t.type = "button";
            t.setAttribute("data-btab", key);
            t.addEventListener("click", () => {
                this.builderTab = key;
                if (this.builderDraft) this.builderDraft.tab = key;
                this.renderBuilder();
                this.repositionBuilder();
            });
            tabs.appendChild(t);
        }
        pop.appendChild(tabs);

        const body = el("div", "ap-b-body");
        if (this.builderTab === "change") this.fillBuilderChange(body, conv, choices);
        else if (this.builderTab === "new") this.fillBuilderNew(body, conv, choices);
        else if (this.builderTab === "restart") this.fillBuilderRestart(body, conv);
        else this.fillBuilderClose(body, conv);
        pop.appendChild(body);
    }

    fillBuilderChange(body, conv, choices) {
        const d = this.builderDraft.change;
        const provOpts = choiceValues(choices.providers, null, d.provider || conv.provider);
        const acctOpts = choiceValues(choices.accounts, d.provider, d.account || conv.account);
        const modOpts = choiceValues(choices.models, d.provider, d.model || conv.model);
        const effOpts = choiceValues(choices.efforts, d.provider, d.effort || conv.effort);

        const grid = el("div", "ap-b-grid");
        const addSel = (label, field, opts, val, blankLabel) => {
            const wrap = el("label", "ap-b-field");
            wrap.appendChild(el("span", "ap-b-lbl", label));
            const sel = el("select", "ap-b-sel");
            sel.setAttribute("data-bfield", field);
            if (blankLabel) {
                const o0 = el("option", null, blankLabel);
                o0.value = "";
                sel.appendChild(o0);
            }
            for (const opt of opts) {
                const o = el("option", null, opt.label);
                o.value = opt.value;
                sel.appendChild(o);
            }
            sel.value = val || "";
            sel.addEventListener("change", () => {
                d[field] = sel.value;
                if (field === "provider") {
                    const nextAccts = choiceValues(choices.accounts, d.provider, null);
                    const nextMods = choiceValues(choices.models, d.provider, null);
                    const nextEffs = choiceValues(choices.efforts, d.provider, null);
                    if (d.account && nextAccts.length && !nextAccts.some(x => x.value === d.account)) d.account = nextAccts[0].value;
                    if (d.model && nextMods.length && !nextMods.some(x => x.value === d.model)) d.model = nextMods[0].value;
                    if (d.effort && nextEffs.length && !nextEffs.some(x => x.value === d.effort)) d.effort = nextEffs[0].value;
                }
                this.renderBuilder();
                this.repositionBuilder();
            });
            wrap.appendChild(sel);
            grid.appendChild(wrap);
        };

        addSel("Provider", "provider", provOpts, d.provider, provOpts.length ? null : "—");
        addSel("Account", "account", acctOpts, d.account, acctOpts.length ? null : "—");
        addSel("Model", "model", modOpts, d.model, modOpts.length ? null : "—");
        addSel("Effort", "effort", effOpts, d.effort, effOpts.length ? null : "—");
        body.appendChild(grid);

        if (configChangesConversation(conv, d)) {
            body.appendChild(el("div", "ap-b-warn", "Starts a fresh conversation; CCDM will ask you to ✅"));
        }

        const cmd = buildConfigCommand(conv, d);
        body.appendChild(el("div", "ap-b-preview", cmd));

        const act = el("div", "ap-b-actions");
        const ins = el("button", "ap-b-go", "Insert command");
        ins.type = "button";
        ins.setAttribute("data-bgo", "change");
        ins.addEventListener("click", () => {
            if (this.insertIntoBox(cmd, {mode: "slash"})) {
                this.clearBuilderDraft(String(conv.channel_id));
                this.closeCommandPopovers();
            }
        });
        act.appendChild(ins);
        body.appendChild(act);
    }

    fillBuilderNew(body, conv, choices) {
        const d = this.builderDraft.newThread;
        const provOpts = choiceValues(choices.providers, null, d.provider);
        const acctOpts = choiceValues(choices.accounts, d.provider || null, d.account);
        const modOpts = choiceValues(choices.models, d.provider || null, d.model);
        const effOpts = choiceValues(choices.efforts, d.provider || null, d.effort);

        if (conv && conv.kind === "thread") {
            body.appendChild(el("div", "ap-b-hint", "Tip: if CCDM requires /thread in the project channel, switch there before sending."));
        }

        const nameWrap = el("label", "ap-b-field ap-b-full");
        nameWrap.appendChild(el("span", "ap-b-lbl", "Thread name"));
        const nameIn = el("input", "ap-b-in");
        nameIn.type = "text";
        nameIn.placeholder = "e.g. fix-auth";
        nameIn.value = d.name;
        nameIn.setAttribute("data-bfield", "name");
        nameWrap.appendChild(nameIn);
        body.appendChild(nameWrap);

        const grid = el("div", "ap-b-grid");
        const addSel = (label, field, opts, val) => {
            const wrap = el("label", "ap-b-field");
            wrap.appendChild(el("span", "ap-b-lbl", label));
            const sel = el("select", "ap-b-sel");
            sel.setAttribute("data-bfield", field);
            const def = el("option", null, "Project default");
            def.value = "";
            sel.appendChild(def);
            for (const opt of opts) {
                const o = el("option", null, opt.label);
                o.value = opt.value;
                sel.appendChild(o);
            }
            sel.value = val || "";
            sel.addEventListener("change", () => {
                d[field] = sel.value;
                if (field === "provider") {
                    const nextAccts = choiceValues(choices.accounts, d.provider || null, null);
                    const nextMods = choiceValues(choices.models, d.provider || null, null);
                    const nextEffs = choiceValues(choices.efforts, d.provider || null, null);
                    if (d.account && !nextAccts.some(x => x.value === d.account)) d.account = "";
                    if (d.model && !nextMods.some(x => x.value === d.model)) d.model = "";
                    if (d.effort && !nextEffs.some(x => x.value === d.effort)) d.effort = "";
                }
                this.renderBuilder();
                this.repositionBuilder();
            });
            wrap.appendChild(sel);
            grid.appendChild(wrap);
        };

        addSel("Provider", "provider", provOpts, d.provider);
        addSel("Account", "account", acctOpts, d.account);
        addSel("Model", "model", modOpts, d.model);
        addSel("Effort", "effort", effOpts, d.effort);
        body.appendChild(grid);

        // W3b Finding 5: textarea preserves pasted multi-line briefs.
        const msgWrap = el("label", "ap-b-field ap-b-full");
        msgWrap.appendChild(el("span", "ap-b-lbl", "First message (optional)"));
        const msgIn = el("textarea", "ap-b-ta");
        msgIn.rows = 2;
        msgIn.placeholder = "Optional opening prompt (line breaks kept)…";
        msgIn.value = d.message;
        msgIn.setAttribute("data-bfield", "message");
        msgWrap.appendChild(msgIn);
        body.appendChild(msgWrap);

        const dashWarn = el("div", "ap-b-warn ap-b-dash-warn", "First message starts with -- — add a word first so CCDM doesn't read it as an option.");
        dashWarn.style.display = /^\s*--/.test(d.message) ? "" : "none";
        body.appendChild(dashWarn);

        const preview = el("div", "ap-b-preview", buildThreadCommand(d) || "/thread <name>");
        body.appendChild(preview);

        const act = el("div", "ap-b-actions");
        const ins = el("button", "ap-b-go", "Insert command");
        ins.type = "button";
        ins.setAttribute("data-bgo", "new");
        const sync = () => {
            const cmd = buildThreadCommand(d);
            preview.textContent = cmd || "/thread <name>";
            dashWarn.style.display = /^\s*--/.test(d.message) ? "" : "none";
            ins.disabled = !cmd;
        };
        nameIn.addEventListener("input", () => { d.name = nameIn.value; sync(); });
        msgIn.addEventListener("input", () => { d.message = msgIn.value; sync(); });
        sync();
        ins.addEventListener("click", () => {
            const cmd = buildThreadCommand(d);
            if (!cmd) { toast("Enter a thread name first", "warning"); return; }
            if (this.insertIntoBox(cmd, {mode: "slash"})) {
                this.clearBuilderDraft(conv ? String(conv.channel_id) : null);
                this.closeCommandPopovers();
            }
        });
        act.appendChild(ins);
        body.appendChild(act);
    }

    fillBuilderRestart(body, conv) {
        const list = el("div", "ap-b-cards");
        const mkCard = (title, desc, cmd, key) => {
            const btn = el("button", "ap-b-card");
            btn.type = "button";
            btn.setAttribute("data-bgo", key);
            btn.append(el("div", "ap-bc-title", title), el("div", "ap-bc-desc", desc), el("div", "ap-bc-cmd", cmd));
            btn.addEventListener("click", () => {
                if (this.insertIntoBox(cmd, {mode: "slash"})) {
                    this.clearBuilderDraft(conv ? String(conv.channel_id) : null);
                    this.closeCommandPopovers();
                }
            });
            list.appendChild(btn);
        };
        mkCard("Restart (keep conversation)", "Restarts the agent session and resumes this conversation.", "/restart", "restart");
        mkCard("Start over", "Clears the conversation context and starts fresh.", "/clear", "clear");
        body.appendChild(list);
    }

    fillBuilderClose(body, conv) {
        body.appendChild(el("div", "ap-b-note", "Archives and ends this thread in CCDM. Inserts /close for you to review and send."));
        const act = el("div", "ap-b-actions");
        const btn = el("button", "ap-b-go ap-b-danger", "Close thread (/close)");
        btn.type = "button";
        btn.setAttribute("data-bgo", "close");
        btn.addEventListener("click", () => {
            if (this.insertIntoBox("/close", {mode: "slash"})) {
                this.clearBuilderDraft(conv ? String(conv.channel_id) : null);
                this.closeCommandPopovers();
            }
        });
        act.appendChild(btn);
        body.appendChild(act);
    }

    docKeyDown(event) {
        if (!this.root || document.hidden) return;
        if (event.key === "Escape") {
            if (this.builderEl || this.chipMenuEl || this.chipEditorEl) {
                event.preventDefault();
                this.closeCommandPopovers();
                return;
            }
            // W6 Finding 6: only close Where was I on Esc when focus is inside the card or nothing specific is focused;
            // never swallow Esc when the user is cancelling a reply, leaving an edit, or closing a Discord popout.
            if (this.whereEl) {
                const active = document.activeElement;
                const focusInCard = !!(active && this.whereEl.contains(active));
                const noFocus = !active || active === document.body || active === document.documentElement;
                if (focusInCard || noFocus) {
                    event.preventDefault();
                    this.closeWhereCard();
                }
                return;
            }
        }
        // Cmd+J (macOS) / Ctrl+J (other) cycles to the next "New reply" thread
        const mod = event.metaKey || event.ctrlKey;
        const isJ = event.code === "KeyJ" || (typeof event.key === "string" && event.key.toLowerCase() === "j");
        if (mod && !event.shiftKey && !event.altKey && isJ) {
            if (this.isCoveredByDiscord() || this.builderEl || this.chipEditorEl) return;
            if (document.querySelector(".pp-overlay.pp-open")) return;
            event.preventDefault();
            event.stopPropagation();
            this.jumpNextNewReply();
            return;
        }
        // Cmd+Shift+; (macOS) / Ctrl+Shift+; (other) toggles the "/" command builder on CCDM channels
        const isSemi = event.code === "Semicolon" || event.key === ";" || event.key === ":";
        if (mod && event.shiftKey && !event.altKey && isSemi) {
            if (!this.state.showCommandBar || this.isCoveredByDiscord()) return;
            const cid = this.currentChannelId();
            if (!this.isCcdmChannel(cid)) return;
            event.preventDefault();
            if (this.builderEl) this.closeCommandPopovers();
            else this.openBuilder();
        }
    }

    docMouseDown(event) {
        const t = event.target;
        const inMainComposer = !!(t && t.closest && t.closest('form [class*="channelTextArea_"]'));
        if (this.builderEl && !this.builderEl.contains(t) && !(this.cmdBar && this.cmdBar.contains(t)) && !inMainComposer) {
            this.builderEl.remove();
            this.builderEl = null;
        }
        if (this.chipMenuEl && !this.chipMenuEl.contains(t)) {
            this.chipMenuEl.remove();
            this.chipMenuEl = null;
        }
        if (this.chipEditorEl && !this.chipEditorEl.contains(t)) {
            this.chipEditorEl.remove();
            this.chipEditorEl = null;
        }
    }

    // ---- W5/W6: "Where was I" card (per-thread memory, notes, links & media shelf) ---------
    noteFor(channelId) {
        const v = this.notes[String(channelId)];
        return typeof v === "string" ? v : "";
    }

    // W6: cap note at 200 characters and save/renderPanel after 400 ms or on blur (never rebuild panel per keystroke).
    setNote(channelId, raw) {
        const id = String(channelId);
        const text = String(raw || "").trim().slice(0, WHERE_NOTE_MAX);
        const prev = this.noteFor(id);
        if (text === prev) return;
        if (text) this.notes[id] = text;
        else delete this.notes[id];
        this.saveNotesSoon();
    }

    flushNoteSave() {
        if (this.noteSaveTimer) {
            clearTimeout(this.noteSaveTimer);
            this.noteSaveTimer = 0;
            this.saveNotes();
            this.renderPanel();
        }
    }

    saveNotes() {
        BdApi.Data.save("AgentsPanel", "notes", this.notes);
    }

    saveNotesSoon() {
        clearTimeout(this.noteSaveTimer);
        this.noteSaveTimer = setTimeout(() => {
            this.noteSaveTimer = 0;
            this.saveNotes();
            this.renderPanel();
        }, 400);
    }

    fetchMessagesFn() {
        if (this.fetchMsgsFn) return this.fetchMsgsFn;
        try {
            const mod = BdApi.Webpack.getByKeys("fetchMessages", "sendMessage") || BdApi.Webpack.getByKeys("fetchMessages");
            if (mod && typeof mod.fetchMessages === "function") this.fetchMsgsFn = opts => mod.fetchMessages(opts);
        } catch (error) { /* stays null */ }
        return this.fetchMsgsFn || null;
    }

    toggleWhereCard() {
        if (this.whereEl) this.closeWhereCard();
        else this.openWhereCard();
    }

    openWhereCard() {
        if (!this.root || this.isCoveredByDiscord()) return false;
        const cid = this.currentChannelId();
        if (!cid) return false;
        if (this.whereEl) { this.renderWhereCard(); return true; }

        this.whereChannelId = cid;
        this.whereLinkSearch = "";
        this.whereLinkCap = WHERE_MAX_LINKS;
        this.whereMediaCap = WHERE_MAX_MEDIA;
        this.whereLoading = false;
        this.whereEnd = false;
        this.whereKey = null;
        this.whereSnapshot = null;
        this.whereCache = null;
        this.whereMediaNodes.clear();

        const card = el("div", "ap-where");
        card.setAttribute("role", "dialog");
        card.setAttribute("aria-label", "Where was I");
        card.setAttribute("tabindex", "-1");

        const headSlot = el("div", "ap-w-head-slot");
        const bodyScroll = el("div", "ap-w-scroll");

        const noticeSlot = el("div", "ap-w-notice-slot");
        const goalSlot = el("div", "ap-w-sec");
        const noteSec = el("div", "ap-w-sec");
        noteSec.appendChild(el("div", "ap-w-lbl", "My note"));
        const noteIn = el("input", "ap-w-note-in");
        noteIn.type = "text";
        noteIn.maxLength = WHERE_NOTE_MAX;
        noteIn.placeholder = "Add a one-line note for this thread…";
        noteIn.setAttribute("aria-label", "My note for this thread");
        noteIn.addEventListener("input", () => {
            if (this.whereChannelId) this.setNote(this.whereChannelId, noteIn.value);
        });
        noteIn.addEventListener("blur", () => { this.flushNoteSave(); });
        noteIn.addEventListener("keydown", ev => {
            if (ev.key === "Enter") { ev.preventDefault(); noteIn.blur(); }
        });
        noteSec.appendChild(noteIn);

        const qaSlot = el("div", "ap-w-qa-slot");

        const linksSec = el("div", "ap-w-sec");
        const linksHead = el("div", "ap-w-row-head");
        const linksTitle = el("span", "ap-w-lbl", "Links");
        const linkSearch = el("input", "ap-w-search");
        linkSearch.type = "text";
        linkSearch.placeholder = "Filter links…";
        linkSearch.setAttribute("aria-label", "Filter links");
        linkSearch.addEventListener("input", () => {
            this.whereLinkSearch = linkSearch.value;
            this.whereLinkCap = WHERE_MAX_LINKS;
            this.whereKey = null;
            this.renderWhereCard();
        });
        linksHead.append(linksTitle, linkSearch);
        const linksList = el("div", "ap-w-links-slot");
        linksSec.append(linksHead, linksList);

        const mediaSlot = el("div", "ap-w-sec");
        const mediaHead = el("div", "ap-w-lbl", "Media (0)");
        const mediaGrid = el("div", "ap-wm-grid");
        const mediaEmpty = el("div", "ap-w-empty", "No images or videos in loaded messages.");
        const mediaMoreSlot = el("div", "ap-w-more-slot");
        mediaSlot.append(mediaHead, mediaGrid, mediaEmpty, mediaMoreSlot);

        bodyScroll.append(noticeSlot, goalSlot, noteSec, qaSlot, linksSec, mediaSlot);
        card.append(headSlot, bodyScroll);
        document.body.appendChild(card);

        this.whereEl = card;
        this.whereShell = {
            headSlot, noticeSlot, goalSlot, noteIn, qaSlot,
            linksTitle, linkSearch, linksList,
            mediaHead, mediaGrid, mediaEmpty, mediaMoreSlot,
        };
        this.renderWhereCard();
        this.positionWhereCard();
        this.syncToastOffset();
        this.renderStrip();
        try { card.focus({preventScroll: true}); } catch (error) { /* ignore */ }
        return true;
    }

    closeWhereCard() {
        clearTimeout(this.whereTimer);
        this.whereTimer = 0;
        this.flushNoteSave();
        if (this.whereEl) { this.whereEl.remove(); this.whereEl = null; }
        this.whereShell = null;
        this.whereChannelId = null;
        this.whereKey = null;
        this.whereLoading = false;
        this.whereEnd = false;
        this.whereSnapshot = null;
        this.whereCache = null;
        this.whereMediaNodes.clear();
        this.syncToastOffset();
        if (this.root) this.renderStrip();
    }

    positionWhereCard() {
        if (!this.whereEl) return;
        const W = window.innerWidth, H = window.innerHeight;
        let rightLimit = W - MARGIN;
        const dkR = window.__dcDock ? dkDock().rect() : null;
        if (dkR && dkR.width > 0 && dkR.left - 10 >= MARGIN + 220) {
            rightLimit = Math.min(rightLimit, dkR.left - 10);
        }
        const cw = Math.min(390, Math.max(220, rightLimit - MARGIN), W - 2 * MARGIN);
        const cp = document.querySelector(".cp-root");
        const cpR = cp ? cp.getBoundingClientRect() : null;
        if (cpR && cpR.width > 0 && cpR.left > cw + 24) rightLimit = Math.min(rightLimit, cpR.left - 10);
        let left = clamp(rightLimit - cw, MARGIN, W - cw - MARGIN);
        // Avoid overlapping an expanded floating Agents panel when room exists beside it.
        if (this.root && !this.state.collapsed && this.state.mode !== "attached") {
            const ar = this.root.getBoundingClientRect();
            if (ar.width > 0 && left < ar.right && left + cw > ar.left) {
                if (ar.left - 10 - cw >= MARGIN) left = ar.left - 10 - cw;
                else if (ar.right + 10 + cw <= rightLimit) left = ar.right + 10;
            }
        }
        const top = this.headerBottom();
        this.whereEl.style.width = cw + "px";
        this.whereEl.style.maxHeight = Math.max(240, H - top - 16) + "px";
        this.whereEl.style.left = Math.round(left) + "px";
        this.whereEl.style.top = Math.round(top) + "px";
    }

    // Cost rule: compute ONLY while card is open and visible; throttle MessageStore bursts to 500 ms.
    onMessagesChanged() {
        if (!this.root || !this.whereEl || document.hidden || this.whereTimer) return;
        const run = () => {
            this.whereTimer = 0;
            this.whereAt = performance.now();
            if (this.root && this.whereEl && !document.hidden) this.renderWhereCard();
        };
        const wait = WHERE_THROTTLE_MS - (performance.now() - this.whereAt);
        if (wait > 0) this.whereTimer = setTimeout(run, wait);
        else this.whereTimer = setTimeout(run, 0);
    }

    jumpToMessage(channelId, messageId) {
        const cid = String(channelId);
        const mid = String(messageId);
        const domMsg = document.getElementById("chat-messages-" + cid + "-" + mid);
        if (domMsg && typeof domMsg.scrollIntoView === "function") {
            try { domMsg.scrollIntoView({behavior: "smooth", block: "center"}); } catch (error) { /* ignore */ }
        }
        const conv = this.byId.get(cid) || {channel_id: cid};
        const guildId = this.resolveGuildId(conv) || this.currentGuildId();
        const go = this.navFn();
        if (go) {
            try { go("/channels/" + (guildId || "@me") + "/" + cid + "/" + mid); return true; }
            catch (error) { /* fallback */ }
        }
        if (domMsg) return true;
        toast("Discord changed; this button can't work right now", "warning");
        return false;
    }

    // W6 Finding 2: accumulate links, media, seen message IDs and earliest message in card memory ONLY (never on disk).
    mergeIntoWhereCache(cid, msgs, meId, prependOlder) {
        if (!this.whereCache || this.whereCache.channelId !== cid) {
            this.whereCache = {channelId: cid, seenIds: new Set(), links: new Map(), media: new Map(), earliestMsg: null};
        }
        const cache = this.whereCache;
        for (const m of msgs) {
            if (m && m.id) cache.seenIds.add(String(m.id));
        }
        const firstUseful = msgs.find(m => m && (String(m.content || "").trim() || (m.attachments && m.attachments.length)));
        if (firstUseful) {
            if (!cache.earliestMsg || prependOlder) cache.earliestMsg = firstUseful;
            else {
                const curTs = msgTimestampMs(cache.earliestMsg);
                const candTs = msgTimestampMs(firstUseful);
                if (!isNaN(candTs) && (isNaN(curTs) || candTs < curTs)) cache.earliestMsg = firstUseful;
            }
        }
        const pageLinks = extractLinksFromMessages(msgs, meId);
        if (prependOlder) {
            // Older page: only add URLs not already seen from newer pages (so newest msgId always wins).
            for (const item of pageLinks) {
                if (!cache.links.has(item.url)) cache.links.set(item.url, item);
            }
        } else {
            // Fresh/present page: newest links first, preserving older cached URLs after them.
            const next = new Map();
            for (const item of pageLinks) next.set(item.url, item);
            for (const [k, v] of cache.links) if (!next.has(k)) next.set(k, v);
            cache.links = next;
        }
        const pageMedia = extractMediaFromMessages(msgs, meId);
        if (prependOlder) {
            for (const item of pageMedia) {
                if (!cache.media.has(item.key)) cache.media.set(item.key, item);
            }
        } else {
            const next = new Map();
            for (const item of pageMedia) next.set(item.key, item);
            for (const [k, v] of cache.media) if (!next.has(k)) next.set(k, v);
            cache.media = next;
        }
        return cache;
    }

    async loadOlderMessages() {
        if (!this.whereEl || this.whereLoading) return;
        const cid = this.currentChannelId();
        if (!cid) return;
        const fetchFn = this.fetchMessagesFn();
        if (!fetchFn) {
            toast("Discord changed; this button can't work right now", "warning");
            return;
        }
        const me = this.stores.UserStore && typeof this.stores.UserStore.getCurrentUser === "function"
            ? this.stores.UserStore.getCurrentUser() : null;
        const meId = me && me.id ? String(me.id) : null;

        // W6 Finding 2: snapshot present-end summary BEFORE loading older messages, so if Discord drops
        // newest messages from memory while paging backward, Last I asked & Last answer stay accurate.
        const initial = getChannelMessagesCollection(this.stores.MessageStore, cid);
        if (!this.whereSnapshot || this.whereSnapshot.channelId !== cid) {
            const sum = summarizeThread(initial.msgs, meId);
            const newest = initial.msgs.length ? String(initial.msgs[initial.msgs.length - 1].id) : null;
            this.whereSnapshot = {
                channelId: cid,
                presentNewestId: newest,
                lastAsked: sum.lastAsked,
                lastAnswer: sum.lastAnswer,
                lastGuest: sum.lastGuest,
            };
        }
        this.mergeIntoWhereCache(cid, initial.msgs, meId, false);

        this.whereLoading = true;
        this.whereKey = null;
        this.renderWhereCard();
        try {
            let safety = 0;
            while (this.whereEl && this.currentChannelId() === cid && safety < 10) {
                safety++;
                const cur = getChannelMessagesCollection(this.stores.MessageStore, cid);
                const cache = this.mergeIntoWhereCache(cid, cur.msgs, meId, true);
                const loadedCount = Math.max(cur.msgs.length, cache.seenIds.size);
                if (loadedCount >= WHERE_MAX_FETCH) { this.whereEnd = true; break; }
                if (cur.hasMoreBefore === false) { this.whereEnd = true; break; }
                const oldestId = cur.msgs.length ? String(cur.msgs[0].id) : undefined;
                if (!oldestId) { this.whereEnd = true; break; }
                const limit = Math.min(100, WHERE_MAX_FETCH - loadedCount);
                await fetchFn({channelId: cid, before: oldestId, limit});
                if (!this.whereEl || this.currentChannelId() !== cid) break;
                const after = getChannelMessagesCollection(this.stores.MessageStore, cid);
                const beforeCount = cache.seenIds.size;
                this.mergeIntoWhereCache(cid, after.msgs, meId, true);
                const afterCount = Math.max(after.msgs.length, cache.seenIds.size);
                const newOldest = after.msgs.length ? String(after.msgs[0].id) : oldestId;
                if (after.hasMoreBefore === false || afterCount >= WHERE_MAX_FETCH || (cache.seenIds.size <= beforeCount && newOldest === oldestId)) {
                    this.whereEnd = true;
                    break;
                }
                this.whereKey = null;
                this.renderWhereCard();
            }
        } catch (error) {
            toast("Could not load older messages", "warning");
        } finally {
            this.whereLoading = false;
            if (this.whereEl) {
                this.whereKey = null;
                this.renderWhereCard();
            }
        }
    }

    renderWhereCard() {
        if (!this.whereEl || !this.whereShell || document.hidden) return;
        const cid = this.currentChannelId();
        if (!cid) { this.closeWhereCard(); return; }
        this.whereChannelId = cid;
        const sh = this.whereShell;
        const conv = this.byId.get(cid);
        const chObj = this.stores.ChannelStore && typeof this.stores.ChannelStore.getChannel === "function"
            ? this.stores.ChannelStore.getChannel(cid) : null;
        const titleText = conv ? rowLabel(conv) : (chObj && chObj.name) || ("Channel " + cid);
        const colInfo = getChannelMessagesCollection(this.stores.MessageStore, cid);
        const msgs = colInfo.msgs;
        const me = this.stores.UserStore && typeof this.stores.UserStore.getCurrentUser === "function"
            ? this.stores.UserStore.getCurrentUser() : null;
        const meId = me && me.id ? String(me.id) : null;

        // Detect if chat has moved away from the newest messages (hasMoreAfter or snapshotted newest id evicted)
        const snap = this.whereSnapshot && this.whereSnapshot.channelId === cid ? this.whereSnapshot : null;
        const newestMissing = Boolean(snap && snap.presentNewestId && msgs.length && !msgs.some(m => String(m.id) === snap.presentNewestId));
        const awayFromPresent = Boolean(colInfo.hasMoreAfter || newestMissing);
        const cache = this.mergeIntoWhereCache(cid, msgs, meId, awayFromPresent);
        const totalLoaded = Math.max(msgs.length, cache.seenIds.size);

        const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
        const firstMsg = msgs.length ? msgs[0] : null;
        const hasMoreBefore = Boolean(colInfo.hasMoreBefore && !this.whereEnd);
        const key = JSON.stringify([
            cid, titleText, totalLoaded, msgs.length, hasMoreBefore, awayFromPresent,
            firstMsg ? String(firstMsg.id) : "",
            lastMsg ? String(lastMsg.id) + ":" + String(lastMsg.editedTimestamp || lastMsg.edited_timestamp || "") : "",
            this.whereLinkSearch, this.whereLinkCap, this.whereMediaCap,
            this.whereLoading, this.whereEnd,
        ]);
        if (key === this.whereKey) return;
        this.whereKey = key;
        this.whereComputes++;

        // Sync inputs without clobbering active typing
        const curNote = this.noteFor(cid);
        if (document.activeElement !== sh.noteIn && sh.noteIn.value !== curNote) sh.noteIn.value = curNote;
        if (document.activeElement !== sh.linkSearch && sh.linkSearch.value !== this.whereLinkSearch) sh.linkSearch.value = this.whereLinkSearch;

        const liveSummary = summarizeThread(msgs, meId);
        // When viewing older messages, preserve snapshotted Last I asked / Last answer / Last guest from the newest end.
        const lastAsked = (awayFromPresent && snap) ? snap.lastAsked : liveSummary.lastAsked;
        const lastAnswer = (awayFromPresent && snap) ? snap.lastAnswer : liveSummary.lastAnswer;
        const lastGuest = (awayFromPresent && snap) ? snap.lastGuest : liveSummary.lastGuest;
        const earliest = cache.earliestMsg || (msgs.length ? msgs[0] : null);
        const goal = earliest ? {
            id: String(earliest.id),
            role: classifyAuthor(earliest, meId),
            author: authorName(earliest),
            text: firstNLines(earliest.content, 2, 220) || (earliest.attachments && earliest.attachments[0] ? earliest.attachments[0].filename || "Attachment" : ""),
        } : liveSummary.goal;

        const allLinks = Array.from(cache.links.values());
        const q = this.whereLinkSearch.trim().toLowerCase();
        const filteredLinks = q
            ? allLinks.filter(l => l.label.toLowerCase().includes(q) || l.url.toLowerCase().includes(q) || l.groupLabel.toLowerCase().includes(q))
            : allLinks;
        const allMedia = Array.from(cache.media.values());

        // Header
        sh.headSlot.textContent = "";
        const head = el("div", "ap-w-head");
        const titleCol = el("div", "ap-w-title-col");
        titleCol.append(el("div", "ap-w-title", "Where was I"), el("div", "ap-w-sub", titleText + " · " + totalLoaded + " loaded"));
        const loadBtn = el("button", "ap-w-load");
        loadBtn.type = "button";
        loadBtn.setAttribute("data-wact", "load-older");
        if (this.whereLoading) {
            loadBtn.textContent = "Loading… (" + totalLoaded + ")";
            loadBtn.disabled = true;
        } else if (totalLoaded >= WHERE_MAX_FETCH) {
            loadBtn.textContent = "500 loaded (most)";
            loadBtn.disabled = true;
        } else if (this.whereEnd || colInfo.hasMoreBefore === false) {
            loadBtn.textContent = "All loaded";
            loadBtn.disabled = true;
        } else {
            loadBtn.textContent = "Load older";
            loadBtn.disabled = !msgs.length;
        }
        loadBtn.title = "Load older messages via Discord (up to 500)";
        loadBtn.addEventListener("click", () => this.loadOlderMessages());
        const closeBtn = el("button", "ap-w-x", "×");
        closeBtn.type = "button";
        closeBtn.setAttribute("aria-label", "Hide Where was I card");
        closeBtn.title = "Hide";
        closeBtn.addEventListener("click", () => this.closeWhereCard());
        head.append(titleCol, loadBtn, closeBtn);
        sh.headSlot.appendChild(head);

        // W6 Finding 2: plain notice when chat is no longer at the newest messages
        sh.noticeSlot.textContent = "";
        if (awayFromPresent) {
            sh.noticeSlot.appendChild(el(
                "div",
                "ap-w-older-banner",
                "Chat is no longer at the newest messages. Last I asked and Last answer stay from before you loaded older history."
            ));
        }

        // W6 Finding 4: label "Goal" only when at thread start; otherwise "Earliest loaded message" + hint
        sh.goalSlot.textContent = "";
        sh.goalSlot.appendChild(el("div", "ap-w-lbl", hasMoreBefore ? "Earliest loaded message" : "Goal"));
        if (goal) {
            const box = el("div", "ap-w-box");
            if (goal.role === "guest") box.appendChild(el("span", "ap-w-guest-tag", "Guest · " + goal.author));
            box.appendChild(el("div", "ap-w-text", goal.text));
            sh.goalSlot.appendChild(box);
            if (hasMoreBefore) {
                sh.goalSlot.appendChild(el("div", "ap-w-hint", "Press Load older to see the start of this thread."));
            }
        } else {
            sh.goalSlot.appendChild(el("div", "ap-w-empty", "No messages loaded for this thread yet."));
        }

        // Last I asked (last 2 owner messages) + Last answer (first 3 lines of last agent reply + Show message) + Guests
        sh.qaSlot.textContent = "";
        const askedSec = el("div", "ap-w-sec");
        askedSec.appendChild(el("div", "ap-w-lbl", "Last I asked"));
        if (lastAsked.length) {
            for (const item of lastAsked) {
                const row = el("div", "ap-w-msg");
                row.appendChild(el("div", "ap-w-text", item.text));
                const meta = el("div", "ap-w-msg-meta");
                meta.appendChild(el("span", "ap-w-when", item.when));
                const jmp = el("button", "ap-w-jmp", "Show message");
                jmp.type = "button";
                jmp.setAttribute("data-wjmp", item.id);
                jmp.addEventListener("click", () => this.jumpToMessage(cid, item.id));
                meta.appendChild(jmp);
                row.appendChild(meta);
                askedSec.appendChild(row);
            }
        } else {
            askedSec.appendChild(el("div", "ap-w-empty", "No messages from you loaded yet."));
        }
        sh.qaSlot.appendChild(askedSec);

        const ansSec = el("div", "ap-w-sec");
        ansSec.appendChild(el("div", "ap-w-lbl", "Last answer"));
        if (lastAnswer) {
            const row = el("div", "ap-w-msg ap-w-ans");
            row.appendChild(el("div", "ap-w-text", lastAnswer.text));
            const meta = el("div", "ap-w-msg-meta");
            meta.appendChild(el("span", "ap-w-when", lastAnswer.author + (lastAnswer.when ? " · " + lastAnswer.when : "")));
            const jmp = el("button", "ap-w-jmp", "Show message");
            jmp.type = "button";
            jmp.setAttribute("data-wjmp", lastAnswer.id);
            jmp.addEventListener("click", () => this.jumpToMessage(cid, lastAnswer.id));
            meta.appendChild(jmp);
            row.appendChild(meta);
            ansSec.appendChild(row);
        } else {
            ansSec.appendChild(el("div", "ap-w-empty", "No agent reply yet. Try Load older."));
        }
        sh.qaSlot.appendChild(ansSec);

        if (lastGuest) {
            const gSec = el("div", "ap-w-sec");
            gSec.appendChild(el("div", "ap-w-lbl", "Guest message"));
            const row = el("div", "ap-w-msg ap-w-guest");
            row.appendChild(el("span", "ap-w-guest-tag", "Guest · " + lastGuest.author));
            row.appendChild(el("div", "ap-w-text", lastGuest.text));
            const meta = el("div", "ap-w-msg-meta");
            meta.appendChild(el("span", "ap-w-when", lastGuest.when));
            const jmp = el("button", "ap-w-jmp", "Show message");
            jmp.type = "button";
            jmp.setAttribute("data-wjmp", lastGuest.id);
            jmp.addEventListener("click", () => this.jumpToMessage(cid, lastGuest.id));
            meta.appendChild(jmp);
            row.appendChild(meta);
            gSec.appendChild(row);
            sh.qaSlot.appendChild(gSec);
        }

        // Links shelf (grouped, deduped, newest first, capped at whereLinkCap; Discord links route in-app)
        sh.linksTitle.textContent = "Links (" + filteredLinks.length + ")";
        sh.linksList.textContent = "";
        if (!filteredLinks.length) {
            sh.linksList.appendChild(el("div", "ap-w-empty", q ? "No matching links." : "No links in loaded messages."));
        } else {
            const shown = filteredLinks.slice(0, this.whereLinkCap);
            const groupOrder = [
                ["prs", "PRs & issues"],
                ["pages", "Pages & artifacts"],
                ["files", "Files & builds"],
                ["other", "Other"],
            ];
            for (const [gKey, gLabel] of groupOrder) {
                const items = shown.filter(l => l.group === gKey);
                if (!items.length) continue;
                const grp = el("div", "ap-wl-group");
                grp.setAttribute("data-lgroup", gKey);
                grp.appendChild(el("div", "ap-wl-ghead", gLabel + " (" + items.length + ")"));
                for (const item of items) {
                    const row = el("div", "ap-wl-row");
                    const main = el("div", "ap-wl-main");
                    const anchor = el("a", "ap-wl-link", item.label);
                    anchor.href = item.url;
                    anchor.target = "_blank";
                    anchor.rel = "noopener noreferrer";
                    anchor.title = item.url;
                    const internalPath = discordInternalPath(item.url);
                    if (internalPath) {
                        anchor.setAttribute("data-discord-path", internalPath);
                        anchor.addEventListener("click", ev => {
                            const go = this.navFn();
                            if (go) {
                                ev.preventDefault();
                                try { go(internalPath); } catch (error) { toast("Discord changed; this button can't work right now", "warning"); }
                            }
                        });
                    }
                    main.appendChild(anchor);
                    const sub = el("div", "ap-wl-sub");
                    if (item.role === "guest") sub.appendChild(el("span", "ap-w-guest-tag", "Guest · " + item.author));
                    if (item.when) sub.appendChild(el("span", null, item.when));
                    main.appendChild(sub);

                    const acts = el("span", "ap-wl-acts");
                    const copyBtn = el("button", "ap-wl-btn", "Copy");
                    copyBtn.type = "button";
                    copyBtn.setAttribute("data-wcopy", item.url);
                    copyBtn.addEventListener("click", () => {
                        copyText(item.url);
                        toast("Link copied", "info");
                    });
                    const jmpBtn = el("button", "ap-wl-btn", "Show message");
                    jmpBtn.type = "button";
                    jmpBtn.setAttribute("data-wjmp", item.msgId);
                    jmpBtn.addEventListener("click", () => this.jumpToMessage(cid, item.msgId));
                    acts.append(copyBtn, jmpBtn);
                    row.append(main, acts);
                    grp.appendChild(row);
                }
                sh.linksList.appendChild(grp);
            }
            if (filteredLinks.length > shown.length) {
                const more = el("button", "ap-w-more", "Show more (" + (filteredLinks.length - shown.length) + " remaining)");
                more.type = "button";
                more.setAttribute("data-wmore", "links");
                more.addEventListener("click", () => {
                    this.whereLinkCap += WHERE_MAX_LINKS;
                    this.whereKey = null;
                    this.renderWhereCard();
                });
                sh.linksList.appendChild(more);
            }
        }

        // Media shelf: reuse tiles keyed by media key so thumbnails never flicker during live message edits!
        sh.mediaHead.textContent = "Media (" + allMedia.length + ")";
        sh.mediaMoreSlot.textContent = "";
        if (!allMedia.length) {
            sh.mediaGrid.textContent = "";
            sh.mediaGrid.style.display = "none";
            sh.mediaEmpty.style.display = "";
            this.whereMediaNodes.clear();
        } else {
            sh.mediaGrid.style.display = "";
            sh.mediaEmpty.style.display = "none";
            const shown = allMedia.slice(0, this.whereMediaCap);
            const activeKeys = new Set();
            for (let i = 0; i < shown.length; i++) {
                const m = shown[i];
                activeKeys.add(m.key);
                let tile = this.whereMediaNodes.get(m.key);
                if (!tile) {
                    tile = el("button", "ap-wm-tile" + (m.plainVideo ? " ap-wm-tile-plain" : ""));
                    tile.type = "button";
                    tile.setAttribute("data-wm-msg", m.msgId);
                    tile.setAttribute("data-wm-key", m.key);
                    tile.title = (m.name || "Media") + (m.role === "guest" ? " (Guest · " + m.author + ")" : "") + (m.when ? " · " + m.when : "") + " · Show message";
                    if (m.thumb) {
                        const img = el("img", "ap-wm-img");
                        img.src = m.thumb;
                        img.alt = m.name || "Media thumbnail";
                        img.loading = "lazy";
                        img.decoding = "async";
                        tile.appendChild(img);
                        if (m.kind === "video") tile.appendChild(el("span", "ap-wm-play", "▶"));
                    } else {
                        tile.append(
                            el("span", "ap-wm-play-center", "▶"),
                            el("span", "ap-wm-fname", m.name || "Video")
                        );
                    }
                    const targetCid = cid, targetMid = m.msgId;
                    tile.addEventListener("click", () => this.jumpToMessage(targetCid, targetMid));
                    this.whereMediaNodes.set(m.key, tile);
                }
                const curAtIdx = sh.mediaGrid.children[i];
                if (curAtIdx !== tile) sh.mediaGrid.insertBefore(tile, curAtIdx || null);
            }
            // Prune any tiles no longer in shown list
            while (sh.mediaGrid.children.length > shown.length) sh.mediaGrid.lastElementChild.remove();
            for (const k of Array.from(this.whereMediaNodes.keys())) {
                if (!activeKeys.has(k)) this.whereMediaNodes.delete(k);
            }
            if (allMedia.length > shown.length) {
                const more = el("button", "ap-w-more", "Show more (" + (allMedia.length - shown.length) + " remaining)");
                more.type = "button";
                more.setAttribute("data-wmore", "media");
                more.addEventListener("click", () => {
                    this.whereMediaCap += WHERE_MAX_MEDIA;
                    this.whereKey = null;
                    this.renderWhereCard();
                });
                sh.mediaMoreSlot.appendChild(more);
            }
        }
        this.positionWhereCard();
    }
};

// ---- W2: dot styling & CSS generation ------------------------------------------------------

const DOT_LOUDNESS = {problem: 5, working: 4, "new-reply": 3, "read-turn": 2, paused: 1, "no-session": 0};

// Compact minute badge for working sidebar rows ("12m", "1h", "<1m").
function compactMin(ms) {
    if (typeof ms !== "number" || isNaN(ms) || ms < 0) return "";
    const m = Math.floor(ms / 60000);
    if (m < 1) return "<1m";
    if (m < 60) return m + "m";
    const h = Math.floor(m / 60);
    return h < 48 ? h + "h" : Math.floor(h / 24) + "d";
}

// Fixed drawing rules mounted ONCE in <style id="ccdm-dots-base"> (never rewritten, so pulse animations never restart,
// and only 3 fixed pseudo-element rules exist regardless of how many threads are in state.json).
const DOTS_BASE_CSS = [
    "/* Static base rules for AgentsPanel v1.4.1 status dots */",
    "@keyframes ccdm-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }",
    '[data-list-item-id^="channels___"] [class*="name_"]::before, [data-cp-id] .cp-head [class*="title"]::before, .pc-item[data-pc-id] .pc-item-name::before { content: var(--ccdm-c, none) !important; display: inline-block !important; width: 7px !important; height: 7px !important; margin-right: 5px !important; vertical-align: middle !important; flex: none !important; opacity: 1 !important; pointer-events: none !important; box-sizing: border-box !important; border-radius: var(--ccdm-rad, 50%) !important; background: var(--ccdm-bg, transparent) !important; box-shadow: var(--ccdm-sh, none) !important; animation: var(--ccdm-anim, none) !important; }',
    // Thread rows: Discord puts the name in a block child of name_, so an inline dot would sit on its own line. Lay the row out in one line.
    '[class*="typeThread_"] [data-list-item-id^="channels___"] [class*="name_"], [class*="typeThread_"][data-list-item-id^="channels___"] [class*="name_"] { display: flex !important; align-items: center !important; min-width: 0 !important; }',
    '[class*="typeThread_"] [data-list-item-id^="channels___"] [class*="name_"] > [class*="overflow_"] { flex: 0 1 auto !important; min-width: 0 !important; }',
    '.pc-bubble[data-pc-id]::after { content: var(--ccdm-c, none) !important; position: absolute !important; bottom: -2px !important; right: -2px !important; width: 7px !important; height: 7px !important; opacity: 1 !important; pointer-events: none !important; box-sizing: border-box !important; z-index: 2 !important; border-radius: var(--ccdm-rad, 50%) !important; background: var(--ccdm-pbg, transparent) !important; box-shadow: var(--ccdm-psh, none) !important; animation: var(--ccdm-anim, none) !important; }',
    '[data-list-item-id^="channels___"] [class*="name_"]::after { content: var(--ccdm-tag, none) !important; display: inline-block !important; margin-left: 5px !important; font-size: 10px !important; font-weight: 600 !important; color: #7bb8ff !important; opacity: 1 !important; vertical-align: baseline !important; pointer-events: none !important; }',
    '@media (prefers-reduced-motion: reduce) { [data-list-item-id^="channels___"] [class*="name_"]::before, [data-cp-id] .cp-head [class*="title"]::before, .pc-item[data-pc-id] .pc-item-name::before, .pc-bubble[data-pc-id]::after { animation: none !important; } }',
].join("\n");

// Per-kind CSS custom property bundles (shape differs as well as colour, for colour-blind safety).
const DOT_KIND_VARS = {
    working: '--ccdm-c:"";--ccdm-rad:50%;--ccdm-bg:#58a6ff;--ccdm-sh:0 0 5px rgba(88,166,255,0.7);--ccdm-pbg:#58a6ff;--ccdm-psh:0 0 0 1.5px #0b0f13;--ccdm-anim:ccdm-pulse 2s ease-in-out infinite;',
    "new-reply": '--ccdm-c:"";--ccdm-rad:50%;--ccdm-bg:#3fcf8e;--ccdm-sh:0 0 4px rgba(63,207,142,0.55);--ccdm-pbg:#3fcf8e;--ccdm-psh:0 0 0 1.5px #0b0f13;',
    "read-turn": '--ccdm-c:"";--ccdm-rad:50%;--ccdm-bg:transparent;--ccdm-sh:inset 0 0 0 1.8px #3fcf8e;--ccdm-pbg:#0b0f13;--ccdm-psh:inset 0 0 0 1.8px #3fcf8e,0 0 0 1px #0b0f13;',
    problem: '--ccdm-c:"";--ccdm-rad:2px;--ccdm-bg:linear-gradient(#fff,#fff) center / 62% 1.6px no-repeat,#f2565c;--ccdm-sh:0 0 4px rgba(242,86,92,0.55);--ccdm-pbg:linear-gradient(#fff,#fff) center / 62% 1.5px no-repeat,#f2565c;--ccdm-psh:0 0 0 1.5px #0b0f13;',
    paused: '--ccdm-c:"";--ccdm-rad:2px;--ccdm-bg:transparent;--ccdm-sh:inset 0 0 0 1.6px #f3b23e;--ccdm-pbg:#0b0f13;--ccdm-psh:inset 0 0 0 1.6px #f3b23e,0 0 0 1px #0b0f13;',
    "no-session": '--ccdm-c:"";--ccdm-rad:50%;--ccdm-bg:transparent;--ccdm-sh:inset 0 0 0 1.5px #8a95a3;--ccdm-pbg:#0b0f13;--ccdm-psh:inset 0 0 0 1.5px #8a95a3,0 0 0 1px #0b0f13;',
};

// W3b Must-Fix 2: emits ONLY exact attribute selectors setting CSS custom properties (zero per-id [class*=...] selectors).
function buildDotsCss(entries, workingTags) {
    if (!entries.length && !workingTags.length) return "";
    const byKind = {};
    for (const [id, kind] of entries) {
        if (!DOT_KIND_VARS[kind]) continue;
        (byKind[kind] = byKind[kind] || []).push(id);
    }
    const rules = ["/* Generated variables by AgentsPanel v1.4.1 */"];
    for (const kind of Object.keys(byKind)) {
        const sels = [];
        for (const id of byKind[kind]) {
            sels.push('[data-list-item-id="channels___' + id + '"]', '[data-pc-id="' + id + '"]', '[data-cp-id="' + id + '"]');
        }
        rules.push(sels.join(",") + "{" + DOT_KIND_VARS[kind] + "}");
    }
    const byTag = {};
    for (const [id, tag] of workingTags) {
        const safeTag = String(tag).replace(/[^a-zA-Z0-9<>+ ]/g, "");
        if (!safeTag) continue;
        (byTag[safeTag] = byTag[safeTag] || []).push('[data-list-item-id="channels___' + id + '"]');
    }
    for (const tag of Object.keys(byTag)) {
        rules.push(byTag[tag].join(",") + '{--ccdm-tag:"' + tag + '";}');
    }
    return rules.join("\n");
}

// ---- conversation formatting helpers -------------------------------------------------------

function isOldThread(c, now) {
    const ref = c.waiting_since || c.turn_end_seen || c.last_owner_activity_at || c.activity_mtime;
    if (!ref) return false;
    const ms = now - Date.parse(ref);
    return !isNaN(ms) && ms > OLDER_MS;
}

// Finding 1: a thread stopped by the operator is NEVER a problem; failed rows older than 3 days move to Older.
function isProblem(c, now) {
    if (!c || c.stop_reason === "operator") return false;
    if (c.status === "stuck" || c.status === "unanswered") return true;
    if (c.status === "failed") return !isOldThread(c, now);
    return false;
}

function updatedLabel(m) {
    if (!m.data) return "No data";
    if (m.stale) return "Not updating since " + clock24(m.generated);
    if (m.ageMs < 60000) return "Updated just now";
    return "Updated " + shortElapsed(m.ageMs) + " ago";
}

function problemRank(c) {
    if (c.status === "stuck") return 0;
    if (c.status === "unanswered") return 1;
    if (c.status === "failed") return 2;
    return 3;
}

function compactPhraseFor(conv) {
    if (conv && (conv.status === "working" || conv.status === "stuck")) return COMPACT_WORKING_PHRASE;
    return "/compact";
}

function stopReasonText(reason) {
    if (reason === "operator") return "Stopped by you — wakes when you reply";
    if (reason === "crashed") return "Agent stopped unexpectedly — wakes when you reply";
    if (reason === "evicted") return "Paused to free memory — wakes when you reply";
    if (reason === "auto-archive") return "Thread archived — wakes when you reply";
    return "Agent stopped — wakes when you reply";
}

function rowLabel(c) {
    if (c.name && c.project && c.name !== c.project) return c.name + " · " + c.project;
    return c.name || c.project || c.channel_id;
}

function shortModel(model) {
    if (!model) return "";
    return String(model).replace(/^claude-/, "").replace(/^gemini-/, "");
}

function shortModelLabel(c) {
    return [c.provider, shortModel(c.model)].filter(Boolean).join(" · ");
}

function fullModelLabel(c) {
    return [c.provider, shortModel(c.model), c.effort, c.account].filter(Boolean).join(" · ");
}

function providerKey(provider) {
    const p = provider ? String(provider).trim().toLowerCase() : "";
    return p === "claude" || p === "gemini" || p === "codex" ? p : "unknown";
}

function stripModelLabel(c) {
    const details = [shortModel(c.model), c.effort, c.account].filter(Boolean);
    const prov = c.provider ? String(c.provider).trim() : "";
    if (providerKey(prov) !== "unknown") return details.length ? details.join(" · ") : prov;
    return [prov, ...details].filter(Boolean).join(" · ");
}

function statusWord(c, now) {
    if (c.status === "stuck") {
        const ref = c.activity_mtime || c.working_since;
        const ms = ref ? now - Date.parse(ref) : NaN;
        return !isNaN(ms) && ms >= 0 ? "Stuck " + shortElapsed(ms) : "Stuck";
    }
    if (c.status === "working") {
        const ref = c.working_since || c.last_owner_activity_at;
        const ms = ref ? now - Date.parse(ref) : NaN;
        return !isNaN(ms) && ms >= 0 ? "Working " + shortElapsed(ms) : "Working";
    }
    if (c.status === "unanswered") {
        if (c.session === "queued") return c.queue_position ? "Queued #" + c.queue_position : "Queued";
        return "Your message not picked up yet";
    }
    if (c.status === "failed") {
        if (c.stop_reason === "operator") return "Stopped by you";
        return "Failed";
    }
    if (c.status === "paused") return "Paused";
    if (c.status === "your-turn") {
        const ms = c.waiting_since ? now - Date.parse(c.waiting_since) : NaN;
        const base = !isNaN(ms) && ms >= 0 ? "Your turn " + shortElapsed(ms) : "Your turn";
        return (c.session === "stopped" || c.session === "none") ? base + " · agent not running, wakes when you reply" : base;
    }
    return "No messages yet";
}

function rowRightText(c, now) {
    if (c.status === "stuck") {
        const ref = c.activity_mtime || c.working_since;
        const ms = ref ? now - Date.parse(ref) : NaN;
        return !isNaN(ms) && ms >= 0 ? "stuck " + shortElapsed(ms) : "stuck";
    }
    if (c.status === "unanswered") {
        if (c.session === "queued") return c.queue_position ? "queued #" + c.queue_position : "queued";
        return "not picked up";
    }
    if (c.status === "failed") return c.stop_reason === "operator" ? "stopped" : "failed";
    if (c.status === "working") {
        const ref = c.working_since || c.last_owner_activity_at;
        const ms = ref ? now - Date.parse(ref) : NaN;
        return !isNaN(ms) && ms >= 0 ? shortElapsed(ms) : "working";
    }
    if (c.status === "your-turn") {
        const ms = c.waiting_since ? now - Date.parse(c.waiting_since) : NaN;
        return !isNaN(ms) && ms >= 0 ? shortElapsed(ms) : "";
    }
    if (c.status === "paused") return "paused";
    return "no messages";
}

function clock24(ts) {
    if (typeof ts !== "number" || isNaN(ts)) return "unknown time";
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

function staleText(generated) {
    return "Status not updating since " + clock24(generated) + ": the background job may be off (run install.sh)";
}

// Finding 11: whole minutes only ("under 1 min" during the first minute) so labels never churn every 5 s.
function shortElapsed(ms) {
    if (typeof ms !== "number" || isNaN(ms)) return "";
    const sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 60) return "under 1 min";
    const min = Math.floor(sec / 60);
    if (min < 60) return min + " min";
    const hr = Math.floor(min / 60);
    if (hr < 48) {
        const rem = min % 60;
        return rem ? hr + "h " + rem + "m" : hr + " h";
    }
    return Math.floor(hr / 24) + " d";
}

function parseMs(iso, fallback = Infinity) {
    if (!iso) return fallback;
    const t = Date.parse(iso);
    return isNaN(t) ? fallback : t;
}

function cmpName(a, b) {
    return rowLabel(a).localeCompare(rowLabel(b));
}

// ---- W5: "Where was I" pure helpers (read-only MessageStore parsing; never writes message text to disk) ----

function loadNotesData() {
    const saved = BdApi.Data.load("AgentsPanel", "notes");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    const out = {};
    for (const k of Object.keys(saved)) {
        if (typeof saved[k] === "string" && saved[k].trim()) out[String(k)] = saved[k].trim().slice(0, WHERE_NOTE_MAX);
    }
    return out;
}

function getChannelMessagesCollection(MessageStore, channelId) {
    const empty = {col: null, msgs: [], hasMoreBefore: false, hasMoreAfter: false};
    if (!MessageStore || typeof MessageStore.getMessages !== "function" || !channelId) return empty;
    try {
        const col = MessageStore.getMessages(String(channelId));
        if (!col) return empty;
        let msgs = [];
        if (Array.isArray(col)) msgs = col;
        else if (Array.isArray(col._array)) msgs = col._array;
        else if (typeof col.toArray === "function") msgs = col.toArray();
        return {
            col,
            msgs,
            hasMoreBefore: typeof col.hasMoreBefore === "boolean" ? col.hasMoreBefore : undefined,
            hasMoreAfter: Boolean(col.hasMoreAfter),
        };
    } catch (error) { /* ignore */ }
    return empty;
}

function msgTimestampMs(msg) {
    const raw = msg && (msg.timestamp || msg.createdAt);
    if (!raw) return NaN;
    return typeof raw === "number" ? raw : (typeof raw.valueOf === "function" && typeof raw !== "string" ? Number(raw.valueOf()) : Date.parse(String(raw)));
}

function classifyAuthor(msg, meId) {
    if (!msg) return "guest";
    if (msg.webhookId || msg.webhook_id) return "agent";
    const aid = msg.author && msg.author.id ? String(msg.author.id) : null;
    if (meId && aid && aid === String(meId)) return "owner";
    return "guest";
}

function authorName(msg) {
    if (!msg || !msg.author) return "Unknown";
    return String(msg.author.globalName || msg.author.username || msg.author.name || "Unknown");
}

function firstNLines(text, maxLines, maxChars) {
    const clean = String(text || "").replace(/\r\n?/g, "\n").trim();
    if (!clean) return "";
    const lines = clean.split("\n").map(l => l.trim()).filter(Boolean).slice(0, maxLines);
    let out = lines.join("\n");
    if (maxChars && out.length > maxChars) out = out.slice(0, maxChars - 1).trimEnd() + "…";
    return out;
}

function msgTimeText(msg) {
    const raw = msg && (msg.timestamp || msg.createdAt);
    if (!raw) return "";
    const ts = typeof raw === "number" ? raw : (typeof raw.valueOf === "function" && typeof raw !== "string" ? Number(raw.valueOf()) : Date.parse(String(raw)));
    if (isNaN(ts)) return "";
    const d = new Date(ts);
    const now = new Date(Date.now());
    const hhmm = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return hhmm;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return d.getDate() + " " + months[d.getMonth()] + " " + hhmm;
}

function summarizeThread(msgs, meId) {
    if (!msgs || !msgs.length) return {goal: null, lastAsked: [], lastAnswer: null, lastGuest: null};
    const first = msgs.find(m => m && (String(m.content || "").trim() || (m.attachments && m.attachments.length)));
    const goal = first ? {
        id: String(first.id),
        role: classifyAuthor(first, meId),
        author: authorName(first),
        text: firstNLines(first.content, 2, 220) || (first.attachments && first.attachments[0] ? first.attachments[0].filename || "Attachment" : ""),
    } : null;

    const ownerMsgs = [];
    let lastAgent = null;
    let lastGuest = null;
    for (const m of msgs) {
        if (!m) continue;
        const text = String(m.content || "").trim();
        if (!text) continue;
        const role = classifyAuthor(m, meId);
        if (role === "owner") ownerMsgs.push(m);
        else if (role === "agent") lastAgent = m;
        else lastGuest = m;
    }

    const lastAsked = ownerMsgs.slice(-2).map(m => ({
        id: String(m.id),
        text: firstNLines(m.content, 2, 180),
        when: msgTimeText(m),
    }));
    const lastAnswer = lastAgent ? {
        id: String(lastAgent.id),
        author: authorName(lastAgent),
        text: firstNLines(lastAgent.content, 3, 280),
        when: msgTimeText(lastAgent),
    } : null;
    const guestSummary = lastGuest ? {
        id: String(lastGuest.id),
        author: authorName(lastGuest),
        text: firstNLines(lastGuest.content, 2, 180),
        when: msgTimeText(lastGuest),
    } : null;
    return {goal, lastAsked, lastAnswer, lastGuest: guestSummary};
}

const URL_RE = new RegExp("\\bhttps?:" + "//[^\\s<>\"'\\x60]+", "gi");

function stripTrailingPunct(raw) {
    let url = String(raw || "");
    while (url.length > 0) {
        const last = url[url.length - 1];
        if (/[.,;:!?\]>]/.test(last)) { url = url.slice(0, -1); continue; }
        if (last === ")") {
            const opens = (url.match(/\(/g) || []).length;
            const closes = (url.match(/\)/g) || []).length;
            if (closes > opens) { url = url.slice(0, -1); continue; }
        }
        break;
    }
    return url;
}

function normalizeUrl(raw) {
    const cleaned = stripTrailingPunct(raw);
    try {
        const u = new URL(cleaned);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        return u.href;
    } catch (error) { return null; }
}

function classifyLink(url, fromAttachment) {
    try {
        const u = new URL(url);
        const host = u.hostname.toLowerCase();
        const p = u.pathname.toLowerCase();
        if (host === "github.com" && (/\/pull\/\d+/.test(p) || /\/issues\/\d+/.test(p))) {
            return {group: "prs", groupLabel: "PRs & issues"};
        }
        if (host === "claude.ai" || host === "claude.site" || host.endsWith(".pages.dev") ||
            host.endsWith(".vercel.app") || host.endsWith(".netlify.app") ||
            host === "figma.com" || host.endsWith(".figma.com") || host === "notion.so" ||
            host.endsWith(".notion.so") || host === "codepen.io" || host === "excalidraw.com" ||
            host === "miro.com" || p.includes("/artifacts/")) {
            return {group: "pages", groupLabel: "Pages & artifacts"};
        }
        if (fromAttachment || host === "cdn.discordapp.com" || host === "media.discordapp.net" ||
            host === "s3.amazonaws.com" || /\.s3[.-]/.test(host) || host === "storage.googleapis.com" ||
            host === "drive.google.com" || host === "docs.google.com" || host === "dropbox.com" || host.endsWith(".dropbox.com")) {
            return {group: "files", groupLabel: "Files & builds"};
        }
        return {group: "other", groupLabel: "Other"};
    } catch (error) {
        return {group: "other", groupLabel: "Other"};
    }
}

const BIDI_CTRL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

function stripBidi(text) {
    return String(text || "").replace(BIDI_CTRL_RE, "");
}

function discordInternalPath(url) {
    try {
        const u = new URL(url);
        const host = u.hostname.toLowerCase();
        if (host !== "discord.com" && host !== "ptb.discord.com" && host !== "canary.discord.com" && host !== "discordapp.com") return null;
        if (/^\/channels\/(@me|\d+)\/\d+(?:\/\d+)?\/?$/.test(u.pathname)) {
            return u.pathname.replace(/\/$/, "");
        }
    } catch (error) { /* ignore */ }
    return null;
}

function linkLabel(url, filename) {
    try {
        const u = new URL(url);
        const host = stripBidi(u.hostname.replace(/^www\./i, ""));
        if (filename) return stripBidi(filename) + " · " + host;
        const segs = u.pathname.split("/").filter(Boolean);
        if (host === "github.com" && segs.length >= 4 && (segs[2] === "pull" || segs[2] === "issues")) {
            return stripBidi(segs[1] + " " + segs[2] + "/" + segs[3]) + " · " + host;
        }
        if (segs.length) {
            const tail = stripBidi(decodeURIComponent(segs[segs.length - 1]));
            const shortTail = tail.length > 34 ? tail.slice(0, 33) + "…" : tail;
            return shortTail + " · " + host;
        }
        return host;
    } catch (error) {
        return stripBidi(filename || url);
    }
}

function attachmentMediaKind(att) {
    if (!att) return null;
    const ct = String(att.content_type || att.contentType || "").toLowerCase();
    const fn = String(att.filename || "");
    if (ct.startsWith("image/") || /\.(png|jpe?g|gif|webp|avif)$/i.test(fn)) return "image";
    if (ct.startsWith("video/") || /\.(mp4|mov|webm|mkv)$/i.test(fn)) return "video";
    return null;
}

function extractLinksFromMessages(msgs, meId) {
    // Walk newest-first so dedupe automatically keeps the newest message reference.
    const seen = new Set();
    const out = [];
    const add = (rawUrl, msg, fromAttachment, filename) => {
        const url = normalizeUrl(rawUrl);
        if (!url || seen.has(url)) return;
        seen.add(url);
        const cls = classifyLink(url, fromAttachment);
        out.push({
            url,
            group: cls.group,
            groupLabel: cls.groupLabel,
            label: linkLabel(url, filename),
            msgId: String(msg.id),
            role: classifyAuthor(msg, meId),
            author: authorName(msg),
            when: msgTimeText(msg),
        });
    };

    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m) continue;
        // 1. Non-media file attachments (images/videos live in the Media shelf)
        for (const att of (Array.isArray(m.attachments) ? m.attachments : [])) {
            if (att && att.url && !attachmentMediaKind(att)) add(att.url, m, true, att.filename || null);
        }
        // 2. Embeds
        for (const emb of (Array.isArray(m.embeds) ? m.embeds : [])) {
            if (!emb) continue;
            if (emb.url) add(emb.url, m, false, null);
            if (emb.author && emb.author.url) add(emb.author.url, m, false, null);
            if (emb.description) {
                for (const match of String(emb.description).matchAll(URL_RE)) add(match[0], m, false, null);
            }
        }
        // 3. Content (including links inside code blocks)
        if (m.content) {
            for (const match of String(m.content).matchAll(URL_RE)) add(match[0], m, false, null);
        }
    }
    return out;
}

// W6 Finding 5: strictly allow https: only; request lightweight 160x120 webp still frames from media.discordapp.net
// (works for both images and videos); for non-proxy videos return a plain play tile instead of loading an .mp4 into <img>.
function safeMediaThumb(rawUrl, kind) {
    const raw = String(rawUrl || "").trim();
    if (!raw) return null;
    try {
        const u = new URL(raw);
        if (u.protocol !== "https:") return null;
        if (u.hostname.toLowerCase() === "media.discordapp.net") {
            u.searchParams.set("format", "webp");
            u.searchParams.set("width", "160");
            u.searchParams.set("height", "120");
            return {thumb: u.href, plainVideo: false, key: u.href};
        }
        if (kind === "video") {
            return {thumb: null, plainVideo: true, key: "plain-video:" + u.href};
        }
        return {thumb: u.href, plainVideo: false, key: u.href};
    } catch (error) {
        return null;
    }
}

function extractMediaFromMessages(msgs, meId) {
    const seen = new Set();
    const out = [];
    const add = (rawUrl, kind, name, msg) => {
        const resolved = safeMediaThumb(rawUrl, kind);
        if (!resolved || seen.has(resolved.key)) return;
        seen.add(resolved.key);
        out.push({
            key: resolved.key,
            thumb: resolved.thumb,
            plainVideo: resolved.plainVideo,
            kind,
            name: stripBidi(name) || (kind === "video" ? "Video" : "Image"),
            msgId: String(msg.id),
            role: classifyAuthor(msg, meId),
            author: authorName(msg),
            when: msgTimeText(msg),
        });
    };

    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m) continue;
        for (const att of (Array.isArray(m.attachments) ? m.attachments : [])) {
            const kind = attachmentMediaKind(att);
            if (!kind) continue;
            const src = att.proxy_url || att.proxyUrl || att.url;
            if (src) add(src, kind, String(att.filename || ""), m);
        }
        for (const emb of (Array.isArray(m.embeds) ? m.embeds : [])) {
            if (!emb) continue;
            const imgObj = emb.image || emb.thumbnail;
            const src = imgObj && (imgObj.proxyURL || imgObj.proxy_url || imgObj.url);
            if (src) {
                const isVid = Boolean(emb.video || emb.type === "video");
                add(src, isVid ? "video" : "image", emb.title || "", m);
            }
        }
    }
    return out;
}

// ---- W3: Command bar & CCDM command builder pure helpers -----------------------------------

function loadChipsData() {
    const saved = BdApi.Data.load("AgentsPanel", "chips");
    if (saved && typeof saved === "object" && Array.isArray(saved.items)) {
        const items = saved.items
            .filter(c => c && typeof c === "object" && c.id && (c.label || c.text))
            .map(c => ({
                id: String(c.id),
                label: String(c.label || c.text),
                text: c.smart === "compact" && !c.text ? null : String(c.text || c.label),
                smart: c.smart === "compact" ? "compact" : null,
                clicks: typeof c.clicks === "number" && isFinite(c.clicks) ? Math.max(0, Math.floor(c.clicks)) : 0,
            }));
        return {
            collapsed: !!saved.collapsed,
            sortByUsage: !!saved.sortByUsage,
            items,
        };
    }
    return {
        collapsed: true,
        sortByUsage: false,
        items: DEFAULT_CHIPS.map(c => Object.assign({}, c)),
    };
}

// Build dropdown options from choices (sorted by last use), optionally filtered by provider,
// always ensuring the current/selected value is present as an option.
function choiceValues(list, providerFilter, currentVal) {
    const out = [];
    const seen = new Set();
    const arr = Array.isArray(list) ? list : [];
    for (const item of arr) {
        if (!item || !item.value) continue;
        if (providerFilter && item.provider && item.provider !== providerFilter) continue;
        const val = String(item.value);
        if (seen.has(val)) continue;
        seen.add(val);
        const label = !providerFilter && item.provider ? val + " (" + item.provider + ")" : val;
        out.push({value: val, label});
    }
    if (currentVal && !seen.has(String(currentVal))) {
        out.unshift({value: String(currentVal), label: String(currentVal)});
    }
    return out;
}

function configChangesConversation(current, picked) {
    const curProv = (current && current.provider) || "";
    const curAcct = (current && current.account) || "";
    const pProv = (picked && picked.provider) || "";
    const pAcct = (picked && picked.account) || "";
    return Boolean((pProv && pProv !== curProv) || (pAcct && pAcct !== curAcct));
}

// Exact CCDM /config syntax: /config [provider=…] [account=…] [model=…] [effort=…] (only changed keys; bare /config if unchanged).
function buildConfigCommand(current, picked) {
    const cur = current || {};
    const p = picked || {};
    const pairs = [];
    for (const key of ["provider", "account", "model", "effort"]) {
        const val = String(p[key] || "").trim();
        const old = String(cur[key] || "").trim();
        if (val && val !== old) pairs.push(key + "=" + val);
    }
    return pairs.length ? "/config " + pairs.join(" ") : "/config";
}

// Exact CCDM /thread syntax: /thread <name> [--provider …] [--account …] [--model …] [--effort …] [first message…]
// Strips quotes from thread name and preserves internal newlines in first message (Finding 5 & 11).
function buildThreadCommand(fields) {
    const f = fields || {};
    const name = String(f.name || "").replace(/["'`]/g, "").trim().replace(/\s+/g, "-");
    if (!name) return "";
    const parts = ["/thread", name];
    if (f.provider && String(f.provider).trim()) parts.push("--provider", String(f.provider).trim());
    if (f.account && String(f.account).trim()) parts.push("--account", String(f.account).trim());
    if (f.model && String(f.model).trim()) parts.push("--model", String(f.model).trim());
    if (f.effort && String(f.effort).trim()) parts.push("--effort", String(f.effort).trim());
    const msg = String(f.message || "").replace(/\r\n?/g, "\n").trim();
    if (msg) parts.push(msg);
    return parts.join(" ");
}

// ---- message box insertion (reused from PromptPad; W3b Finding 7 skips inline message edit boxes) ----

const MSG_ITEM_SEL = '[class*="messageListItem"], [id^="chat-messages-"], [class*="message_"]';

function mainChatForm() {
    const main = [...document.querySelectorAll('main[class*="chatContent"]')].find(m => !m.closest(".cp-root") && m.getBoundingClientRect().width > 0);
    if (!main) return null;
    const scope = main.parentElement || main;
    const forms = [...scope.querySelectorAll("form")].filter(f =>
        !f.closest(".cp-root") && !f.closest(MSG_ITEM_SEL) &&
        (main.contains(f) || f.parentElement === main.parentElement)
    );
    if (!forms.length) return null;
    // Prefer the bottom chat composer form containing channelTextArea_ (never an inline message edit form).
    const form = [...forms].reverse().find(f => f.querySelector('[class*="channelTextArea_"]'))
        || forms[forms.length - 1];
    const area = form.querySelector('[class*="channelTextArea_"]') || form.querySelector('[role="textbox"][contenteditable="true"]');
    let anchor = area;
    while (anchor && anchor.parentElement && anchor.parentElement !== form) anchor = anchor.parentElement;
    while (anchor && anchor.previousElementSibling &&
        /attachedBars_|channelAttachmentArea_/.test(String(anchor.previousElementSibling.className || ""))) {
        anchor = anchor.previousElementSibling;
    }
    return {main, form, anchor: anchor || form.firstChild};
}

function moveCaretToEnd(box, editor) {
    try {
        if (editor && typeof editor.select === "function" && Array.isArray(editor.children) && editor.children.length) {
            const lastBlock = editor.children.length - 1;
            const node = editor.children[lastBlock];
            const kids = Array.isArray(node.children) ? node.children : null;
            if (kids && kids.length) {
                const lastLeaf = kids.length - 1;
                const text = typeof kids[lastLeaf].text === "string" ? kids[lastLeaf].text : "";
                const pt = {path: [lastBlock, lastLeaf], offset: text.length};
                editor.select({anchor: pt, focus: pt});
            }
        }
    } catch (error) { /* fallback to DOM range below */ }
    try {
        box.focus();
        const sel = window.getSelection();
        if (sel) {
            const range = document.createRange();
            range.selectNodeContents(box);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
        }
    } catch (error) { /* ignore */ }
}

function mainChatBox() {
    const found = mainChatForm();
    if (!found) return null;
    const {main, form} = found;
    const box = [...form.querySelectorAll('[role="textbox"][contenteditable="true"]')].find(b => !b.closest(MSG_ITEM_SEL));
    if (!box) return null;
    const key = Object.keys(main).find(k => k.startsWith("__reactFiber"));
    let fiber = key && main[key];
    for (let depth = 0; fiber && depth < 25; depth++, fiber = fiber.return) {
        const ref = fiber.stateNode && fiber.stateNode.dispatchGroupRef;
        const group = ref && ref.current;
        if (group && group.emitter && typeof group.emitter.emit === "function" && typeof group.emitter.listeners === "function") {
            return group.emitter.listeners("INSERT_TEXT").length ? {main, box, group} : null;
        }
    }
    return null;
}

function boxText(box) {
    const read = node => {
        let text = "";
        for (const child of node.childNodes) {
            if (child.nodeType === 3) text += child.nodeValue;
            else if (child.nodeType !== 1) continue;
            else if (child.tagName === "IMG") text += child.getAttribute("alt") || "";
            else text += read(child) + (/^(DIV|P)$/.test(child.tagName) ? "\n" : "");
        }
        return text;
    };
    return read(box).replace(/[\uFEFF\u200B]/g, "");
}

function slateEditor(box) {
    const key = Object.keys(box).find(k => k.startsWith("__reactFiber"));
    let fiber = key && box[key];
    for (let depth = 0; fiber && depth < 40; depth++, fiber = fiber.return) {
        const editor = fiber.memoizedProps && fiber.memoizedProps.editor;
        if (editor && typeof editor.apply === "function" && Array.isArray(editor.children)) return editor;
    }
    return null;
}

function editorText(editor) {
    const read = nodes => (Array.isArray(nodes) ? nodes : []).map(n => {
        if (typeof n.text === "string") return n.text;
        return read(n.children);
    }).join("");
    return read(editor.children);
}

function landed(before, after, text) {
    const squash = s => String(s || "").replace(/\s+/g, "");
    const want = squash(text).slice(0, 60), a = squash(after);
    return a !== squash(before) && a.includes(want);
}

function copyText(text) {
    try {
        if (typeof DiscordNative !== "undefined" && DiscordNative.clipboard && typeof DiscordNative.clipboard.copy === "function") {
            DiscordNative.clipboard.copy(text);
            return true;
        }
    } catch (error) { /* next way */ }
    try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        if (ok) return true;
    } catch (error) { /* next way */ }
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            navigator.clipboard.writeText(text).catch(() => {});
            return true;
        }
    } catch (error) { /* none left */ }
    return false;
}

function toast(text, type) {
    try { BdApi.UI.showToast(text, {type: type || "info"}); } catch (error) { /* ignore */ }
}

// ---- DOM & SVG helpers ---------------------------------------------------------------------

function visible(node) {
    if (!node || !node.isConnected) return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility !== "hidden";
}

function firstMatch(root, selectors) {
    for (const s of selectors) {
        const n = root.querySelector(s);
        if (n) return n;
    }
    return null;
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
}

function keyed(tag, className, key, text) {
    const node = el(tag, className, text);
    node.setAttribute("data-k", key);
    return node;
}

function svgEl(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const name in attrs || {}) node.setAttribute(name, String(attrs[name]));
    return node;
}

const ICONS = {
    agents: [
        ["rect", {x: 2.2, y: 3.4, width: 9.6, height: 7.4, rx: 2.2}],
        ["circle", {cx: 5.2, cy: 7.1, r: 0.9, fill: "currentColor", stroke: "none"}],
        ["circle", {cx: 8.8, cy: 7.1, r: 0.9, fill: "currentColor", stroke: "none"}],
        ["path", {d: "M7 1.4v2"}],
        ["path", {d: "M4.5 12.6h5"}],
    ],
    chevron: [["path", {d: "M3.5 8.75 7 5.25l3.5 3.5"}]],
    caret: [["path", {d: "M5.25 3.5 8.75 7l-3.5 3.5"}]],
    clock: [["circle", {cx: 7, cy: 7, r: 5.3}], ["path", {d: "M7 4.2V7l1.9 1.3"}]],
    error: [["path", {d: "M7 1.6 12.8 12H1.2Z"}], ["path", {d: "M7 5.6v2.6"}], ["path", {d: "M7 10.1v.1"}]],
    hide: [["path", {d: "M3.5 3.5 10.5 10.5"}], ["path", {d: "M10.5 3.5 3.5 10.5"}]],
    dock: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M8.8 2.3v9.4"}], ["path", {d: "M4.2 7h2.8"}], ["path", {d: "M5.8 5.6 7.2 7 5.8 8.4"}]],
    float: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M8.8 2.3v9.4"}], ["path", {d: "M7.2 7H4.4"}], ["path", {d: "M5.8 5.6 4.4 7l1.4 1.4"}]],
    split: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M7 2.3v9.4"}]],
    stack: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M1.8 8.4h10.4"}]],
};

function icon(name) {
    const svg = svgEl("svg", {class: "ap-icon ap-icon-" + name, viewBox: "0 0 14 14", "aria-hidden": "true", focusable: "false"});
    for (const [tag, attrs] of ICONS[name]) svg.appendChild(svgEl(tag, attrs));
    return svg;
}

function providerLogo(provider) {
    const key = providerKey(provider);
    const svg = svgEl("svg", {
        class: "ap-strip-logo ap-strip-logo-" + key,
        viewBox: "0 0 24 24",
        width: 14,
        height: 14,
        "data-provider": key,
        "aria-hidden": "true",
        focusable: "false",
    });
    if (key === "claude") {
        // Anthropic / Claude warm terracotta starburst
        svg.appendChild(svgEl("path", {
            d: "M12 12L12 1.6M12 12L16.3 4.55M12 12L21.01 6.8M12 12L20.6 12M12 12L21.01 17.2M12 12L16.3 19.45M12 12L12 22.4M12 12L7.7 19.45M12 12L2.99 17.2M12 12L3.4 12M12 12L2.99 6.8M12 12L7.7 4.55",
            fill: "none",
            stroke: "#D97757",
            "stroke-width": "1.9",
            "stroke-linecap": "round",
        }));
        svg.appendChild(svgEl("circle", {cx: 12, cy: 12, r: 2.6, fill: "#D97757"}));
    } else if (key === "gemini") {
        // Google Gemini 4-point sparkle with blue-to-violet gradient
        const defs = svgEl("defs");
        const grad = svgEl("linearGradient", {id: "ap-prov-gemini-grad", x1: "0%", y1: "0%", x2: "100%", y2: "100%"});
        grad.appendChild(svgEl("stop", {offset: "0%", "stop-color": "#4E8FF7"}));
        grad.appendChild(svgEl("stop", {offset: "55%", "stop-color": "#7482FA"}));
        grad.appendChild(svgEl("stop", {offset: "100%", "stop-color": "#A374F9"}));
        defs.appendChild(grad);
        svg.appendChild(defs);
        svg.appendChild(svgEl("path", {
            d: "M12 1.6C12.45 7.55 16.45 11.55 22.4 12C16.45 12.45 12.45 16.45 12 22.4C11.55 16.45 7.55 12.45 1.6 12C7.55 11.55 11.55 7.55 12 1.6Z",
            fill: "url(#ap-prov-gemini-grad)",
        }));
    } else if (key === "codex") {
        // OpenAI 6-petal hexagonal bloom knot
        svg.appendChild(svgEl("path", {
            d: "M14.45 13.41L14.45 5.44A3.55 3.55 0 1 0 7.54 6.60M14.45 10.59L7.54 6.60A3.55 3.55 0 1 0 5.10 13.16M12.00 9.17L5.10 13.16A3.55 3.55 0 1 0 9.55 18.56M9.55 10.59L9.55 18.56A3.55 3.55 0 1 0 16.46 17.40M9.55 13.41L16.46 17.40A3.55 3.55 0 1 0 18.90 10.84M12.00 14.83L18.90 10.84A3.55 3.55 0 1 0 14.45 5.44",
            fill: "none",
            stroke: "#10A37F",
            "stroke-width": "1.75",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
        }));
    } else {
        // Clean fallback dot/glyph for unknown provider
        svg.appendChild(svgEl("circle", {cx: 12, cy: 12, r: 7.5, fill: "none", stroke: "#9AA6B2", "stroke-width": "1.8"}));
        svg.appendChild(svgEl("circle", {cx: 12, cy: 12, r: 3.1, fill: "#9AA6B2"}));
    }
    return svg;
}

function morphChildren(live, next) {
    const nextKids = Array.from(next.childNodes);
    const keyOf = (node, i) => node.nodeType === 1 && node.hasAttribute("data-k") ? "k:" + node.getAttribute("data-k") : "i:" + node.nodeName + ":" + i;
    const pool = new Map();
    Array.from(live.childNodes).forEach((node, i) => pool.set(keyOf(node, i), node));
    nextKids.forEach((node, i) => {
        const key = keyOf(node, i);
        let use = pool.get(key);
        if (use && (use.nodeName !== node.nodeName || use.namespaceURI !== node.namespaceURI)) use = null;
        if (use) { pool.delete(key); morphNode(use, node); }
        else use = node;
        const at = live.childNodes[i];
        if (at !== use) live.insertBefore(use, at || null);
    });
    for (const node of pool.values()) if (node.parentNode === live) node.remove();
}

function morphNode(live, next) {
    if (live.nodeType === 3) { if (live.nodeValue !== next.nodeValue) live.nodeValue = next.nodeValue; return; }
    if (live.nodeType !== 1) return;
    for (const attr of Array.from(next.attributes)) if (live.getAttribute(attr.name) !== attr.value) live.setAttribute(attr.name, attr.value);
    for (const attr of Array.from(live.attributes)) if (!next.hasAttribute(attr.name)) live.removeAttribute(attr.name);
    morphChildren(live, next);
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function setVar(node, name, value) { if (node.style.getPropertyValue(name) !== value) node.style.setProperty(name, value); }

const CSS = `
/* All panel rules scoped under .ap-root; strip rules scoped under .ap-strip (plus :has(.ap-strip) header rules). Solid surfaces readable under any theme. */
.ap-root {
  --ap-text: #ecf0f3; --ap-text-2: #b3bcc5; --ap-text-3: #838e99; --ap-line: rgba(255, 255, 255, 0.075);
  --ap-accent: var(--main-color, #2a9d8f); --ap-accent-hi: color-mix(in srgb, var(--ap-accent) 72%, white);
  --ap-green: #3fcf8e; --ap-green-t: #7fe0b3; --ap-amber: #f3b23e; --ap-amber-t: #f7cb7c;
  --ap-red: #f2565c; --ap-red-t: #f78a8e; --ap-blue: #58a6ff; --ap-blue-t: #8ec5ff; --ap-grey: #8a95a3;
  position: fixed; z-index: 2147483000; width: 360px; display: flex; flex-direction: column; overflow: hidden;
  box-sizing: border-box; color: var(--ap-text); user-select: none; -webkit-font-smoothing: antialiased;
  font: 12px/1.35 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-variant-numeric: tabular-nums; letter-spacing: 0; text-align: left;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.95), rgba(10, 13, 17, 0.95));
  border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 12px;
  box-shadow: 0 18px 44px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05); }
.ap-root.ap-covered { display: none !important; }
.ap-root::before { content: ""; position: absolute; top: 0; left: 14px; right: 14px; height: 1px; pointer-events: none; z-index: 1;
  background: linear-gradient(90deg, transparent, rgba(69, 194, 177, 0.75) 30%, rgba(243, 178, 62, 0.5) 72%, transparent); }
.ap-root.ap-stale::before { background: linear-gradient(90deg, transparent, rgba(243, 178, 62, 0.85) 30%, rgba(243, 178, 62, 0.35) 72%, transparent); }
.ap-root *, .ap-root *::before, .ap-root *::after { box-sizing: border-box; }
.ap-root.ap-dragging { opacity: 0.9; }
.ap-root button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
  font: inherit; color: inherit; -webkit-tap-highlight-color: transparent; }
.ap-root [role="button"] { cursor: pointer; }
.ap-root svg { display: block; flex: none; overflow: visible; }
.ap-root .ap-icon { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.55; stroke-linecap: round; stroke-linejoin: round; }
.ap-root .ap-off { display: none !important; }

/* header */
.ap-root .ap-header { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 7px 8px 12px; cursor: grab;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015)); border-bottom: 1px solid var(--ap-line); }
.ap-root.ap-dragging .ap-header { cursor: grabbing; }
.ap-root .ap-title { flex: none; display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 13px; letter-spacing: 0.01em; }
.ap-root .ap-title .ap-icon-agents { width: 14px; height: 14px; color: var(--ap-accent-hi); }
.ap-root .ap-summary { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; margin-left: auto; }
.ap-root .ap-chip { display: inline-flex; align-items: center; gap: 3px; height: 20px; line-height: 20px; padding: 0 7px; border-radius: 10px;
  font-size: 10.5px; font-weight: 600; white-space: nowrap; color: var(--ap-text-2);
  background: rgba(255, 255, 255, 0.07); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1); }
.ap-root .ap-chip-n { font-weight: 700; }
.ap-root .ap-chip.ap-green { color: var(--ap-green-t); background: rgba(63, 207, 142, 0.12); box-shadow: inset 0 0 0 1px rgba(63, 207, 142, 0.3); }
.ap-root .ap-chip.ap-blue { color: var(--ap-blue-t); background: rgba(88, 166, 255, 0.13); box-shadow: inset 0 0 0 1px rgba(88, 166, 255, 0.34); }
.ap-root .ap-chip.ap-amber { color: var(--ap-amber-t); background: rgba(243, 178, 62, 0.12); box-shadow: inset 0 0 0 1px rgba(243, 178, 62, 0.32); }
.ap-root .ap-chip.ap-red { color: var(--ap-red-t); background: rgba(242, 86, 92, 0.13); box-shadow: inset 0 0 0 1px rgba(242, 86, 92, 0.34); }
.ap-root .ap-toggle, .ap-root .ap-mode { flex: none; width: 22px; height: 22px; border-radius: 7px; color: var(--ap-text-3); transition: background-color 120ms ease, color 120ms ease; }
.ap-root .ap-mode.ap-mode-on { color: var(--ap-accent-hi); }
.ap-root .ap-toggle:hover, .ap-root .ap-mode:hover { color: var(--ap-text); background: rgba(255, 255, 255, 0.08); }
.ap-root.ap-attached { position: relative !important; left: auto !important; top: auto !important; right: auto !important;
  width: auto !important; max-width: none !important; max-height: none !important; z-index: auto !important; }
.ap-root.ap-attached .ap-header-slot, .ap-root.ap-attached .ap-banner-slot, .ap-root.ap-attached .ap-footer-slot { flex: none; }
.ap-root.ap-attached .ap-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; max-height: none; }
.ap-root.ap-attached .ap-grip { display: none !important; }
.ap-root.dk-tab > :not(.ap-header-slot) { display: none !important; }
.ap-root.dk-tab .ap-header { height: 36px; padding: 0 7px 0 12px; border-bottom: 0; cursor: pointer; }
.ap-root.dk-tab:hover .ap-header { background: linear-gradient(180deg, rgba(255, 255, 255, 0.09), rgba(255, 255, 255, 0.035)); }
.ap-root.dk-tab .ap-summary { flex-wrap: nowrap; min-width: 0; overflow: hidden; }
.ap-root.dk-tab .ap-chip { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* banner */
.ap-root .ap-banner { flex: none; display: flex; align-items: flex-start; gap: 7px; margin: 8px 10px 0; padding: 6px 9px;
  border-radius: 8px; font-size: 11px; line-height: 1.4; border: 1px solid; border-left-width: 3px; }
.ap-root .ap-banner .ap-icon { width: 13px; height: 13px; margin-top: 1px; }
.ap-root .ap-banner-warn { color: var(--ap-amber-t); background: rgba(243, 178, 62, 0.09); border-color: rgba(243, 178, 62, 0.28) rgba(243, 178, 62, 0.28) rgba(243, 178, 62, 0.28) var(--ap-amber); }
.ap-root .ap-banner-bad { color: var(--ap-red-t); background: rgba(242, 86, 92, 0.1); border-color: rgba(242, 86, 92, 0.3) rgba(242, 86, 92, 0.3) rgba(242, 86, 92, 0.3) var(--ap-red); }

/* filter bar */
.ap-root .ap-filter-bar { flex: none; display: flex; align-items: center; gap: 5px; padding: 8px 10px 4px; }
.ap-root .ap-filter { flex: 1 1 auto; min-width: 0; height: 26px; padding: 0 9px; border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.1); background: rgba(0, 0, 0, 0.32); color: var(--ap-text);
  font: inherit; font-size: 11.5px; outline: none; }
.ap-root .ap-filter::placeholder { color: var(--ap-text-3); }
.ap-root .ap-filter:focus { border-color: var(--ap-accent-hi); }
.ap-root .ap-filter-clear { flex: none; width: 22px; height: 22px; border-radius: 6px; color: var(--ap-text-3); font-size: 14px; }
.ap-root .ap-filter-clear:hover { color: var(--ap-text); background: rgba(255, 255, 255, 0.08); }
.ap-root .ap-hidden-btn { flex: none; height: 22px; padding: 0 7px; border-radius: 6px; font-size: 10.5px; font-weight: 600;
  color: var(--ap-accent-hi); background: rgba(42, 157, 143, 0.14); border: 1px solid rgba(69, 194, 177, 0.3); white-space: nowrap; }
.ap-root .ap-hidden-btn:hover { background: rgba(42, 157, 143, 0.24); }

/* body + sections */
.ap-root .ap-body { flex: 1 1 auto; min-height: 0; max-height: 490px; overflow-y: auto; padding: 2px 6px 8px 8px;
  scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.16) transparent; }
.ap-root.ap-sized .ap-body { max-height: none; }
.ap-root.ap-stale .ap-body { opacity: 0.78; }
.ap-root .ap-section { display: flex; align-items: center; gap: 6px; margin: 9px 0 3px; padding: 2px 4px; border-radius: 5px;
  font-size: 10px; font-weight: 700; letter-spacing: 0.09em; text-transform: uppercase; line-height: 16px; transition: background-color 120ms ease; }
.ap-root .ap-section:hover { background: rgba(255, 255, 255, 0.04); }
.ap-root .ap-sec-problems { color: var(--ap-red-t); }
.ap-root .ap-sec-new { color: var(--ap-green-t); }
.ap-root .ap-sec-working { color: var(--ap-blue-t); }
.ap-root .ap-sec-read { color: var(--ap-text-2); }
.ap-root .ap-sec-older { color: var(--ap-text-3); }
.ap-root .ap-caret { width: 10px; height: 10px; display: inline-flex; margin-left: -1px; }
.ap-root .ap-caret .ap-icon { width: 10px; height: 10px; stroke-width: 2; transition: transform 150ms ease; }
.ap-root .ap-section[aria-expanded="true"] .ap-caret .ap-icon { transform: rotate(90deg); }
.ap-root .ap-count { min-width: 17px; height: 15px; padding: 0 5px; border-radius: 8px; text-align: center; line-height: 15px;
  font-size: 9.5px; letter-spacing: 0; color: var(--ap-text-2); background: rgba(255, 255, 255, 0.07); }
.ap-root .ap-rule { flex: 1; height: 1px; margin-left: 4px; background: linear-gradient(90deg, rgba(255, 255, 255, 0.1), transparent); }
.ap-root .ap-group-empty { padding: 4px 10px 6px; font-size: 11px; color: var(--ap-text-3); }

/* unified status dots (same colour + shape across panel rows, hover card, strip, sidebar, pins, panes) */
.ap-root .ap-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--ap-grey); }
.ap-root .ap-dk-working { border-radius: 50%; background: var(--ap-blue); box-shadow: 0 0 6px rgba(88, 166, 255, 0.6); }
.ap-root .ap-dk-new-reply { border-radius: 50%; background: var(--ap-green); box-shadow: 0 0 6px rgba(63, 207, 142, 0.5); }
.ap-root .ap-dk-read-turn { border-radius: 50%; background: transparent; box-shadow: inset 0 0 0 1.8px var(--ap-green); }
.ap-root .ap-dk-problem { border-radius: 2px; background: linear-gradient(#fff, #fff) center / 62% 1.6px no-repeat, var(--ap-red); box-shadow: 0 0 6px rgba(242, 86, 92, 0.5); }
.ap-root .ap-dk-paused { border-radius: 2px; background: transparent; box-shadow: inset 0 0 0 1.6px var(--ap-amber); }
.ap-root .ap-dk-no-session { border-radius: 50%; background: transparent; box-shadow: inset 0 0 0 1.5px var(--ap-grey); }

/* rows */
.ap-root .ap-row { display: flex; align-items: center; gap: 3px; border-radius: 7px; transition: background-color 120ms ease; }
.ap-root .ap-row:hover { background: rgba(255, 255, 255, 0.055); }
.ap-root .ap-row-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; align-items: stretch; gap: 2px;
  padding: 5px 6px 5px 8px; text-align: left; }
.ap-root .ap-row-unread .ap-row-name { font-weight: 700; color: #fff; }
.ap-root .ap-row-unread .ap-row-proj { color: var(--ap-text-2); }
.ap-root .ap-row-unread .ap-row-time { font-weight: 700; color: var(--ap-green-t); }
.ap-root .ap-row-dim { opacity: 0.68; }
.ap-root .ap-row-dim:hover { opacity: 0.95; }
.ap-root .ap-row-nojmp .ap-row-main { opacity: 0.82; }
.ap-root .ap-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ap-root .ap-row-title { flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 12px; }
.ap-root .ap-row-name { color: var(--ap-text); font-weight: 600; }
.ap-root .ap-row-sep { color: var(--ap-text-3); }
.ap-root .ap-row-proj { color: var(--ap-text-3); font-weight: 400; font-size: 11px; }
.ap-root .ap-row-time { flex: none; font-size: 11px; font-weight: 600; color: var(--ap-text-2); white-space: nowrap; }
.ap-root .ap-row-sub { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-left: 13px; font-size: 10.5px; color: var(--ap-text-3); }
.ap-root .ap-row-note { padding-left: 13px; font-size: 10.5px; color: var(--ap-accent-hi); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ap-root .ap-row-model { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ap-root .ap-row-meta { flex: none; display: inline-flex; align-items: center; gap: 5px; }
.ap-root .ap-row-tag { padding: 0 5px; border-radius: 4px; font-size: 9.5px; font-weight: 500; color: var(--ap-text-3); background: rgba(255, 255, 255, 0.05); }
.ap-root .ap-row-ctx { padding: 0 5px; border-radius: 4px; font-size: 10px; font-weight: 600; color: var(--ap-text-2); background: rgba(255, 255, 255, 0.06); }
.ap-root .ap-row-ctx.ap-ctx-amber { color: var(--ap-amber-t); background: rgba(243, 178, 62, 0.14); }
.ap-root .ap-row-ctx.ap-ctx-red { color: var(--ap-red-t); background: rgba(242, 86, 92, 0.16); }
.ap-root .ap-row-hide { flex: none; width: 22px; height: 22px; margin-right: 4px; border-radius: 6px; color: var(--ap-text-3); opacity: 0.45;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease; }
.ap-root .ap-row:hover .ap-row-hide, .ap-root .ap-row-hide:focus-visible { opacity: 1; }
.ap-root .ap-row-hide:hover { color: var(--ap-text); background: rgba(255, 255, 255, 0.1); }
.ap-root .ap-row-hide .ap-icon { width: 11px; height: 11px; }

/* footer + settings */
.ap-root .ap-footer { flex: none; display: flex; flex-direction: column; gap: 4px; padding: 5px 22px 5px 12px;
  font-size: 10.5px; color: var(--ap-text-3); border-top: 1px solid var(--ap-line); background: rgba(0, 0, 0, 0.16); }
.ap-root .ap-footer-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; }
.ap-root .ap-dots-warn, .ap-root .ap-read-warn { font-size: 10px; line-height: 1.3; color: var(--ap-amber-t); }
.ap-root .ap-settings { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.ap-root .ap-set-btn { flex: none; white-space: nowrap; height: 20px; padding: 0 7px; border-radius: 6px; font-size: 10.5px; font-weight: 600; color: var(--ap-text-3);
  background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(255, 255, 255, 0.08); transition: background-color 120ms ease, color 120ms ease; }
.ap-root .ap-set-btn.ap-on { color: #fff; background: rgba(42, 157, 143, 0.38); border-color: rgba(69, 194, 177, 0.5); }
.ap-root .ap-set-btn:hover { background: rgba(255, 255, 255, 0.1); }
.ap-root .ap-set-btn.ap-on:hover { background: rgba(42, 157, 143, 0.52); }

/* text helpers & empty states */
.ap-root .ap-red-text { color: var(--ap-red-t) !important; }
.ap-root .ap-warn-text { color: var(--ap-amber-t) !important; }
.ap-root .ap-muted { color: var(--ap-text-3); }
.ap-root .ap-empty { padding: 14px 6px 10px; color: var(--ap-text-3); display: flex; flex-direction: column; gap: 4px; }
.ap-root .ap-empty-title { color: var(--ap-text); font-weight: 600; font-size: 12.5px; margin-bottom: 2px; }
.ap-root .ap-path { font-family: var(--code-font, ui-monospace, Menlo, monospace); font-size: 10px; color: var(--ap-text-2); word-break: break-all;
  user-select: text; padding: 5px 7px; border-radius: 6px; background: rgba(0, 0, 0, 0.32); border: 1px solid var(--ap-line); }

/* collapsed dock orb + count badge */
.ap-root.ap-collapsed { width: 32px; height: 32px; min-width: 0; overflow: visible; background: none; border: 0; border-radius: 50%; box-shadow: none; }
.ap-root.ap-collapsed::before { display: none; }
html[data-cv-nosidebar] .ap-root.ap-collapsed { transform: none !important; width: 24px; height: 24px; -webkit-app-region: no-drag; }
html[data-cv-nosidebar] .ap-root.ap-collapsed .ap-orb { transform: scale(0.75); transform-origin: top left; }
.ap-root .ap-orb { position: absolute; inset: 0; width: 32px; height: 32px; border-radius: 50%; color: var(--ap-accent-hi); cursor: pointer;
  --ap-ring: rgba(130, 141, 152, 0.55); --ap-glow: transparent;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.94), rgba(10, 13, 17, 0.94)); border: 1.5px solid var(--ap-ring);
  box-shadow: 0 0 10px -1px var(--ap-glow), 0 6px 16px -6px rgba(0, 0, 0, 0.7), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  transition: border-color 160ms ease, box-shadow 160ms ease, background-color 120ms ease; }
.ap-root .ap-orb-green { --ap-ring: rgba(63, 207, 142, 0.92); --ap-glow: rgba(63, 207, 142, 0.42); }
.ap-root .ap-orb-blue { --ap-ring: rgba(88, 166, 255, 0.92); --ap-glow: rgba(88, 166, 255, 0.42); }
.ap-root .ap-orb-red { --ap-ring: rgba(242, 86, 92, 0.95); --ap-glow: rgba(242, 86, 92, 0.55); }
.ap-root .ap-orb-idle { --ap-ring: rgba(138, 149, 163, 0.55); --ap-glow: transparent; }
.ap-root .ap-orb-grey { --ap-ring: rgba(138, 149, 163, 0.55); --ap-glow: transparent; }
.ap-root .ap-orb:hover { background: linear-gradient(180deg, rgba(29, 37, 45, 0.96), rgba(15, 19, 24, 0.96)); }
.ap-root .ap-orb .ap-icon-agents { width: 16px; height: 16px; }
.ap-root .ap-orb:focus-visible { outline: 2px solid var(--ap-accent-hi); outline-offset: 2px; }
.ap-root .ap-orb-badge { position: absolute; top: -4px; right: -4px; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px;
  display: inline-flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 700; line-height: 1;
  color: #07160f; background: var(--ap-green); box-shadow: 0 0 0 1.5px #0b0f13; }
.ap-root .ap-orb-badge-green { color: #07160f; background: var(--ap-green); }
.ap-root .ap-orb-badge-red { color: #fff; background: var(--ap-red); }

/* hover card */
.ap-root .ap-card { position: absolute; left: var(--ap-card-x, -150px); top: var(--ap-card-y, 40px); width: max-content; max-width: min(360px, calc(100vw - 16px));
  max-height: calc(100vh - 16px); overflow: hidden; pointer-events: none; visibility: hidden; opacity: 0; transform: translateY(-4px);
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.96), rgba(10, 13, 17, 0.96)); border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 10px;
  box-shadow: 0 14px 36px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s linear 120ms; }
.ap-root.ap-card-above .ap-card { transform: translateY(4px); }
.ap-root .ap-orb:hover ~ .ap-card, .ap-root .ap-orb:focus-visible ~ .ap-card { visibility: visible; opacity: 1; transform: none;
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s; }
.ap-root .ap-card-head { display: flex; align-items: center; gap: 10px; padding: 7px 10px 7px 11px; border-bottom: 1px solid var(--ap-line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015)); }
.ap-root .ap-mini { padding: 6px 11px 8px; display: flex; flex-direction: column; gap: 3px; }
.ap-root .ap-mini-line { display: flex; align-items: center; gap: 7px; font-size: 11.5px; line-height: 18px; color: var(--ap-text-2); }
.ap-root .ap-mini-name { min-width: 0; color: var(--ap-text); font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ap-root .ap-mini-when { margin-left: auto; padding-left: 10px; white-space: nowrap; color: var(--ap-text-3); font-size: 11px; }

/* resize grip */
.ap-root .ap-grip { position: absolute; right: 0; bottom: 0; width: 18px; height: 18px; cursor: nwse-resize; color: rgba(255, 255, 255, 0.26); }
.ap-root .ap-grip::before { content: ""; position: absolute; right: 4px; bottom: 4px; width: 2px; height: 2px; border-radius: 1px; background: currentColor;
  box-shadow: -4px 0 0 currentColor, 0 -4px 0 currentColor, -8px 0 0 currentColor, -4px -4px 0 currentColor, 0 -8px 0 currentColor; }
.ap-root .ap-grip:hover { color: var(--ap-accent-hi); }

.ap-root :focus { outline: none; }
.ap-root :focus-visible { outline: 2px solid var(--ap-accent-hi); outline-offset: -2px; }

/* ---- conversation strip in Discord's channel header -------------------------------------- */
section[class*="title_"]:has(.ap-strip) { height: auto !important; min-height: 49px; }
section[class*="title_"]:has(> .ap-strip) { flex-direction: column; align-items: stretch; }
div[class*="upperContainer_"]:has(.ap-strip) { height: auto !important; min-height: 32px; padding-top: 4px; padding-bottom: 4px; align-items: center; }
div[class*="children_"]:has(> .ap-strip) { height: auto !important; min-height: 32px; overflow-x: clip; overflow-y: visible; }
.ap-strip { flex: 0 1 auto; min-width: 0; max-width: 100%; min-height: 24px; height: auto; margin-left: 10px; padding: 3px 8px;
  display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; border-radius: 12px; box-sizing: border-box;
  background: rgba(15, 20, 26, 0.88); border: 1px solid rgba(255, 255, 255, 0.11);
  color: #e4e9ee; font: 500 11.5px/1.25 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-variant-numeric: tabular-nums; user-select: none;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.28); }
.ap-strip.ap-strip-wrapped { align-self: flex-start; width: fit-content; margin: 0 12px 6px 12px; }
.ap-strip.ap-strip-channel { padding: 0 6px; }
.ap-strip.ap-strip-stale { border-color: rgba(243, 178, 62, 0.45); opacity: 0.82; }
.ap-strip .ap-strip-div { flex: none; color: rgba(255, 255, 255, 0.2); font-size: 10px; }
.ap-strip .ap-strip-model { flex: 1 1 48px; min-width: 0; display: inline-flex; align-items: center; gap: 5px;
  white-space: normal; overflow-wrap: break-word;
  color: #e4e9ee; font-size: 11.5px; font-weight: 600; line-height: 1.25; }
.ap-strip .ap-strip-logo { flex: none; width: 14px; height: 14px; display: block; }
.ap-strip .ap-strip-model-txt { flex: 1 1 auto; min-width: 0; white-space: normal; overflow-wrap: break-word; }
.ap-strip .ap-ctx { all: unset; box-sizing: border-box; flex: none; display: inline-flex; align-items: center; gap: 5px;
  height: 18px; padding: 0 4px; border-radius: 6px; cursor: pointer;
  transition: background-color 120ms ease; }
.ap-strip.ap-strip-channel .ap-ctx { margin-right: 0; }
.ap-strip .ap-ctx:hover { background: rgba(255, 255, 255, 0.1); }
.ap-strip .ap-ctx:focus-visible { outline: 1.5px solid #45c2b1; outline-offset: 1px; }
.ap-strip .ap-ctx-track { width: 34px; height: 5px; border-radius: 3px; background: rgba(255, 255, 255, 0.14); overflow: hidden; display: block; }
.ap-strip .ap-ctx-fill { display: block; height: 100%; border-radius: 3px; background: #3fcf8e; }
.ap-strip .ap-ctx-amber .ap-ctx-fill { background: #f3b23e; }
.ap-strip .ap-ctx-red .ap-ctx-fill { background: #f2565c; }
.ap-strip .ap-ctx-pct { font-size: 10.5px; font-weight: 600; color: #c7d0d9; }
.ap-strip .ap-ctx-amber .ap-ctx-pct { color: #f7cb7c; }
.ap-strip .ap-ctx-red .ap-ctx-pct { color: #f78a8e; }
.ap-strip .ap-where-btn { all: unset; box-sizing: border-box; flex: none; display: inline-flex; align-items: center; gap: 4px;
  height: 18px; padding: 0 7px; border-radius: 6px; cursor: pointer; font-size: 10.5px; font-weight: 600;
  color: #cfe6e2; background: rgba(42, 157, 143, 0.22); border: 1px solid rgba(69, 194, 177, 0.34);
  transition: background-color 120ms ease, color 120ms ease; }
.ap-strip .ap-where-btn:hover, .ap-strip .ap-where-btn.ap-on { color: #fff; background: rgba(42, 157, 143, 0.48); border-color: rgba(69, 194, 177, 0.65); }
.ap-strip .ap-where-btn:focus-visible { outline: 1.5px solid #45c2b1; outline-offset: 1px; }
.ap-strip .ap-wb-ico { font-size: 11px; line-height: 1; }
/* Narrow header crowding order: c2 iconizes Where was I -> c3 hides context track ("NN%" only); provider/model/effort/account always stays visible and wraps */
.ap-strip.ap-strip-c2 .ap-wb-txt { display: none; }
.ap-strip.ap-strip-c2 .ap-where-btn { padding: 0 5px; }
.ap-strip.ap-strip-c3 .ap-ctx-track { display: none; }

/* ---- sidebar hover card (delegated from sidebar <nav>) ----------------------------------- */
.ap-nav-card { position: fixed; left: 0; top: 0; z-index: 2147483050; pointer-events: none; visibility: hidden; opacity: 0;
  max-width: 300px; padding: 7px 10px; border-radius: 9px; box-sizing: border-box;
  font: 11.5px/1.35 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-variant-numeric: tabular-nums; color: #ecf0f3;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.97), rgba(10, 13, 17, 0.97));
  border: 1px solid rgba(255, 255, 255, 0.1);
  box-shadow: 0 12px 30px -8px rgba(0, 0, 0, 0.78), 0 2px 6px rgba(0, 0, 0, 0.35);
  transition: opacity 110ms ease, visibility 0s linear 110ms; }
.ap-nav-card.ap-on { visibility: visible; opacity: 1; transition: opacity 110ms ease, visibility 0s; }
.ap-nav-card .ap-nc-head { display: flex; align-items: center; gap: 6px; font-weight: 700; font-size: 12px; color: #fff; }
.ap-nav-card .ap-nc-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ap-nav-card .ap-nc-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #8a95a3; }
.ap-nav-card .ap-nc-working { background: #58a6ff; }
.ap-nav-card .ap-nc-new-reply { background: #3fcf8e; }
.ap-nav-card .ap-nc-read-turn { background: transparent; box-shadow: inset 0 0 0 1.8px #3fcf8e; }
.ap-nav-card .ap-nc-problem { border-radius: 2px; background: linear-gradient(#fff, #fff) center / 62% 1.6px no-repeat, #f2565c; }
.ap-nav-card .ap-nc-paused { border-radius: 2px; background: transparent; box-shadow: inset 0 0 0 1.6px #f3b23e; }
.ap-nav-card .ap-nc-no-session { background: transparent; box-shadow: inset 0 0 0 1.5px #8a95a3; }
.ap-nav-card .ap-nc-status { margin-top: 2px; font-weight: 600; color: #d3dbe3; }
.ap-nav-card .ap-nc-meta { margin-top: 2px; font-size: 10.5px; color: #95a0ac; }
.ap-nav-card .ap-nc-note { margin-top: 3px; font-size: 10px; color: #838e99; }

/* ---- clickable finished-turn alert toasts (W3b Finding 6: top-right below header; W6 Finding 3: offset below card header when open) ---- */
.ap-toasts { position: fixed; top: 90px; right: 16px; z-index: 2147483100;
  display: flex; flex-direction: column; align-items: flex-end; gap: 6px; pointer-events: none;
  font: 12.5px/1.3 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif); }
.ap-toasts.ap-toasts-below-where { top: 148px; }
.ap-toasts .ap-toast { pointer-events: auto; display: inline-flex; align-items: center; gap: 6px; padding: 6px 8px 6px 11px;
  border-radius: 10px; color: #f1f5f8;
  background: linear-gradient(180deg, rgba(22, 29, 36, 0.96), rgba(12, 16, 21, 0.96));
  border: 1px solid rgba(63, 207, 142, 0.42);
  box-shadow: 0 12px 30px -8px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.4); }
.ap-toasts .ap-toast-failed { border-color: rgba(242, 86, 92, 0.5); }
.ap-toasts .ap-toast-btn { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: 7px; cursor: pointer;
  font-weight: 600; color: inherit; }
.ap-toasts .ap-toast-btn:hover { color: #fff; }
.ap-toasts .ap-toast-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #3fcf8e; }
.ap-toasts .ap-toast-failed .ap-toast-dot { border-radius: 2px; background: #f2565c; }
.ap-toasts .ap-toast-x { all: unset; box-sizing: border-box; width: 18px; height: 18px; border-radius: 5px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; color: #8b96a2; font-size: 14px; }
.ap-toasts .ap-toast-x:hover { color: #fff; background: rgba(255, 255, 255, 0.1); }

/* ---- W3: command bar above main chat's message box + "/" builder + chip menus (Finding 9: no z-index) ---- */
.ap-cmdbar { flex: none; display: flex; align-items: center; gap: 5px; height: 30px; min-height: 30px; max-height: 30px;
  margin: 0 0 6px 0; padding: 0 2px; box-sizing: border-box; user-select: none;
  font: 500 11.5px/1 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif); color: #e4e9ee; }
.ap-cmdbar button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer; font: inherit; color: inherit; -webkit-tap-highlight-color: transparent; }
.ap-cmdbar .ap-cb-toggle, .ap-cmdbar .ap-cb-add, .ap-cmdbar .ap-cb-slash { flex: none; height: 24px; min-width: 24px; padding: 0 7px;
  border-radius: 7px; font-weight: 700; font-size: 12px; color: #c7d0d9;
  background: rgba(15, 20, 26, 0.9); border: 1px solid rgba(255, 255, 255, 0.12);
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease; }
.ap-cmdbar .ap-cb-toggle:hover, .ap-cmdbar .ap-cb-add:hover { color: #fff; background: rgba(34, 43, 53, 0.96); border-color: rgba(255, 255, 255, 0.22); }
.ap-cmdbar .ap-cb-slash { color: #7fe0b3; border-color: rgba(63, 207, 142, 0.36); background: rgba(16, 32, 28, 0.92); font-family: var(--code-font, ui-monospace, Menlo, monospace); }
.ap-cmdbar .ap-cb-slash:hover { color: #fff; background: rgba(42, 157, 143, 0.42); border-color: rgba(63, 207, 142, 0.65); }
.ap-cmdbar .ap-cb-track { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 5px;
  overflow-x: auto; overflow-y: hidden; white-space: nowrap; scrollbar-width: none; padding: 1px 0; }
.ap-cmdbar .ap-cb-track::-webkit-scrollbar { display: none; }
.ap-cmdbar .ap-cb-chip { flex: none; height: 24px; padding: 0 9px; border-radius: 12px; white-space: nowrap;
  color: #dce3ea; background: rgba(16, 22, 29, 0.9); border: 1px solid rgba(255, 255, 255, 0.11);
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease; }
.ap-cmdbar .ap-cb-chip:hover { color: #fff; background: rgba(33, 44, 56, 0.96); border-color: rgba(127, 224, 179, 0.4); }
.ap-cmdbar .ap-cb-chip.ap-cb-smart { border-color: rgba(88, 166, 255, 0.35); color: #a9d0ff; }
.ap-cmdbar .ap-cb-chip:focus-visible, .ap-cmdbar .ap-cb-toggle:focus-visible, .ap-cmdbar .ap-cb-add:focus-visible, .ap-cmdbar .ap-cb-slash:focus-visible { outline: 1.5px solid #45c2b1; outline-offset: 1px; }

.ap-cb-menu { position: fixed; z-index: 2147483120; min-width: 170px; padding: 5px; border-radius: 9px; box-sizing: border-box;
  display: flex; flex-direction: column; gap: 2px;
  font: 500 12px/1.3 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif); color: #ecf0f3;
  background: linear-gradient(180deg, rgba(20, 26, 33, 0.98), rgba(11, 15, 20, 0.98));
  border: 1px solid rgba(255, 255, 255, 0.12); box-shadow: 0 14px 36px -8px rgba(0, 0, 0, 0.8); }
.ap-cb-menu .ap-cbm-item { all: unset; box-sizing: border-box; display: flex; align-items: center; padding: 6px 9px; border-radius: 6px;
  cursor: pointer; color: #e4e9ee; font: inherit; }
.ap-cb-menu .ap-cbm-item:hover { background: rgba(255, 255, 255, 0.09); color: #fff; }
.ap-cb-menu .ap-cbm-danger { color: #f78a8e; }
.ap-cb-menu .ap-cbm-danger:hover { background: rgba(242, 86, 92, 0.2); color: #fff; }
.ap-cb-menu .ap-cbm-dis { opacity: 0.38; cursor: default; }
.ap-cb-menu .ap-cbm-dis:hover { background: none; color: #e4e9ee; }
.ap-cb-menu .ap-cbm-sep { height: 1px; margin: 3px 4px; background: rgba(255, 255, 255, 0.09); }

.ap-cb-editor { position: fixed; z-index: 2147483130; width: 260px; padding: 10px 12px; border-radius: 10px; box-sizing: border-box;
  display: flex; flex-direction: column; gap: 6px;
  font: 12px/1.35 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif); color: #ecf0f3;
  background: linear-gradient(180deg, rgba(20, 26, 33, 0.98), rgba(11, 15, 20, 0.98));
  border: 1px solid rgba(255, 255, 255, 0.12); box-shadow: 0 16px 40px -8px rgba(0, 0, 0, 0.82); }
.ap-cb-editor .ap-cbe-title { font-weight: 700; font-size: 12.5px; color: #fff; }
.ap-cb-editor .ap-cbe-lbl { font-size: 10.5px; font-weight: 600; color: #9aa5b1; }
.ap-cb-editor .ap-cbe-in { width: 100%; box-sizing: border-box; height: 28px; padding: 0 8px; border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.14); background: rgba(0, 0, 0, 0.36); color: #fff; font: inherit; outline: none; }
.ap-cb-editor .ap-cbe-in:focus { border-color: #45c2b1; }
.ap-cb-editor .ap-cbe-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 4px; }
.ap-cb-editor .ap-cbe-btn { all: unset; box-sizing: border-box; height: 26px; padding: 0 11px; border-radius: 6px; cursor: pointer;
  font-size: 11.5px; font-weight: 600; color: #c7d0d9; background: rgba(255, 255, 255, 0.08); }
.ap-cb-editor .ap-cbe-btn:hover { background: rgba(255, 255, 255, 0.15); color: #fff; }
.ap-cb-editor .ap-cbe-save { color: #07160f; background: #3fcf8e; }
.ap-cb-editor .ap-cbe-save:hover { background: #5be0a3; color: #07160f; }

.ap-builder { position: fixed; z-index: 2147483125; width: 372px; max-width: calc(100vw - 16px); border-radius: 12px; box-sizing: border-box;
  overflow: hidden; color: #ecf0f3; user-select: none;
  font: 12px/1.35 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  background: linear-gradient(180deg, rgba(20, 26, 33, 0.98), rgba(10, 14, 19, 0.98));
  border: 1px solid rgba(255, 255, 255, 0.12); box-shadow: 0 18px 46px -10px rgba(0, 0, 0, 0.84), 0 2px 8px rgba(0, 0, 0, 0.4); }
.ap-builder *, .ap-builder *::before, .ap-builder *::after { box-sizing: border-box; }
.ap-builder .ap-b-head { display: flex; align-items: center; gap: 8px; padding: 9px 10px 8px 12px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08); background: rgba(255, 255, 255, 0.03); }
.ap-builder .ap-b-title { font-weight: 700; font-size: 13px; color: #fff; }
.ap-builder .ap-b-scope { margin-left: auto; font-size: 10.5px; color: #8c98a4; }
.ap-builder .ap-b-x { all: unset; box-sizing: border-box; width: 22px; height: 22px; border-radius: 6px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; color: #9aa5b1; font-size: 15px; }
.ap-builder .ap-b-x:hover { color: #fff; background: rgba(255, 255, 255, 0.1); }
.ap-builder .ap-b-tabs { display: flex; gap: 4px; padding: 7px 10px 6px; border-bottom: 1px solid rgba(255, 255, 255, 0.07); }
.ap-builder .ap-b-tab { all: unset; box-sizing: border-box; flex: 1 1 auto; height: 25px; padding: 0 6px; border-radius: 6px;
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer; font-size: 11px; font-weight: 600;
  color: #a6b1bc; background: rgba(255, 255, 255, 0.04); border: 1px solid transparent; white-space: nowrap; }
.ap-builder .ap-b-tab:hover { color: #fff; background: rgba(255, 255, 255, 0.09); }
.ap-builder .ap-b-tab.ap-on { color: #fff; background: rgba(42, 157, 143, 0.36); border-color: rgba(69, 194, 177, 0.52); }
.ap-builder .ap-b-tab-red { color: #f78a8e; }
.ap-builder .ap-b-tab-red.ap-on { color: #fff; background: rgba(242, 86, 92, 0.34); border-color: rgba(242, 86, 92, 0.6); }
.ap-builder .ap-b-body { padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 8px; }
.ap-builder .ap-b-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.ap-builder .ap-b-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.ap-builder .ap-b-full { width: 100%; }
.ap-builder .ap-b-lbl { font-size: 10.5px; font-weight: 600; color: #9aa5b1; }
.ap-builder .ap-b-sel, .ap-builder .ap-b-in, .ap-builder .ap-b-ta { width: 100%; padding: 0 8px; border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.14); background: rgba(0, 0, 0, 0.38); color: #f1f5f8; font: inherit; outline: none; }
.ap-builder .ap-b-sel, .ap-builder .ap-b-in { height: 28px; }
.ap-builder .ap-b-ta { min-height: 46px; padding: 6px 8px; resize: vertical; line-height: 1.35; }
.ap-builder .ap-b-sel:focus, .ap-builder .ap-b-in:focus, .ap-builder .ap-b-ta:focus { border-color: #45c2b1; }
.ap-builder .ap-b-hint { font-size: 10.5px; color: #95a0ac; line-height: 1.35; }
.ap-builder .ap-b-warn { padding: 6px 9px; border-radius: 7px; font-size: 11px; font-weight: 600; color: #f7cb7c;
  background: rgba(243, 178, 62, 0.12); border: 1px solid rgba(243, 178, 62, 0.38); }
.ap-builder .ap-b-preview { padding: 6px 9px; border-radius: 7px; font-family: var(--code-font, ui-monospace, Menlo, monospace);
  font-size: 11px; color: #7fe0b3; background: rgba(0, 0, 0, 0.42); border: 1px solid rgba(255, 255, 255, 0.09);
  word-break: break-word; white-space: pre-wrap; user-select: text; }
.ap-builder .ap-b-actions { display: flex; justify-content: flex-end; gap: 6px; }
.ap-builder .ap-b-go { all: unset; box-sizing: border-box; height: 28px; padding: 0 13px; border-radius: 7px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 700;
  color: #07160f; background: #3fcf8e; }
.ap-builder .ap-b-go:hover { background: #5be0a3; }
.ap-builder .ap-b-go:disabled { opacity: 0.45; cursor: default; }
.ap-builder .ap-b-go.ap-b-danger { color: #fff; background: #f2565c; }
.ap-builder .ap-b-go.ap-b-danger:hover { background: #f56d72; }
.ap-builder .ap-b-cards { display: flex; flex-direction: column; gap: 7px; }
.ap-builder .ap-b-card { all: unset; box-sizing: border-box; display: flex; flex-direction: column; gap: 2px; padding: 8px 10px;
  border-radius: 8px; cursor: pointer; background: rgba(255, 255, 255, 0.045); border: 1px solid rgba(255, 255, 255, 0.1); }
.ap-builder .ap-b-card:hover { background: rgba(255, 255, 255, 0.09); border-color: rgba(63, 207, 142, 0.4); }
.ap-builder .ap-bc-title { font-weight: 700; font-size: 12px; color: #fff; }
.ap-builder .ap-bc-desc { font-size: 11px; color: #a6b1bc; }
.ap-builder .ap-bc-cmd { margin-top: 2px; font-family: var(--code-font, ui-monospace, Menlo, monospace); font-size: 11px; color: #7fe0b3; }
.ap-builder .ap-b-note { font-size: 11.5px; color: #c7d0d9; line-height: 1.4; }

/* ---- W5/W6: "Where was I" floating side card (Finding 3: z-index below Discord's pop-up layer) ---- */
.ap-where { position: fixed; z-index: 95; width: 390px; display: flex; flex-direction: column; overflow: hidden;
  box-sizing: border-box; color: #ecf0f3; user-select: text; -webkit-font-smoothing: antialiased; outline: none;
  font: 12px/1.38 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-variant-numeric: tabular-nums; text-align: left;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.97), rgba(10, 13, 17, 0.97));
  border: 1px solid rgba(255, 255, 255, 0.11); border-radius: 12px;
  box-shadow: 0 18px 46px -10px rgba(0, 0, 0, 0.82), 0 2px 8px rgba(0, 0, 0, 0.4); }
.ap-where.ap-covered { display: none !important; }
.ap-where *, .ap-where *::before, .ap-where *::after { box-sizing: border-box; }
.ap-where button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer; font: inherit; color: inherit; -webkit-tap-highlight-color: transparent; }
.ap-where .ap-w-head { display: flex; align-items: center; gap: 8px; padding: 9px 9px 8px 12px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08); background: rgba(255, 255, 255, 0.035); user-select: none; }
.ap-where .ap-w-title-col { flex: 1 1 auto; min-width: 0; }
.ap-where .ap-w-title { font-weight: 700; font-size: 13px; color: #fff; }
.ap-where .ap-w-sub { font-size: 10.5px; color: #95a0ac; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ap-where .ap-w-load { flex: none; height: 22px; padding: 0 8px; border-radius: 6px; font-size: 10.5px; font-weight: 600;
  color: #7fe0b3; background: rgba(42, 157, 143, 0.18); border: 1px solid rgba(69, 194, 177, 0.35); white-space: nowrap; }
.ap-where .ap-w-load:hover:not(:disabled) { background: rgba(42, 157, 143, 0.36); color: #fff; }
.ap-where .ap-w-load:disabled { opacity: 0.45; cursor: default; }
.ap-where .ap-w-x { flex: none; width: 22px; height: 22px; border-radius: 6px; color: #9aa5b1; font-size: 15px; }
.ap-where .ap-w-x:hover { color: #fff; background: rgba(255, 255, 255, 0.1); }
.ap-where .ap-w-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 10px;
  scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.16) transparent; }
.ap-where .ap-w-sec { display: flex; flex-direction: column; gap: 5px; }
.ap-where .ap-w-qa-slot { display: flex; flex-direction: column; gap: 10px; }
.ap-where .ap-w-lbl { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #8c98a4; user-select: none; }
.ap-where .ap-w-box, .ap-where .ap-w-msg { padding: 7px 9px; border-radius: 8px; background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(255, 255, 255, 0.075); }
.ap-where .ap-w-ans { border-left: 2.5px solid #3fcf8e; }
.ap-where .ap-w-guest { border-left: 2.5px solid #f3b23e; }
.ap-where .ap-w-guest-tag { display: inline-block; margin-bottom: 3px; margin-right: 6px; padding: 0 5px; border-radius: 4px;
  font-size: 9.5px; font-weight: 700; color: #f7cb7c; background: rgba(243, 178, 62, 0.14); }
.ap-where .ap-w-text { white-space: pre-wrap; word-break: break-word; color: #e6ecf1; font-size: 11.5px; line-height: 1.4; }
.ap-where .ap-w-msg-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; font-size: 10px; color: #8c98a4; }
.ap-where .ap-w-jmp { height: 18px; padding: 0 7px; border-radius: 5px; font-size: 10px; font-weight: 600;
  color: #8ec5ff; background: rgba(88, 166, 255, 0.14); border: 1px solid rgba(88, 166, 255, 0.3); }
.ap-where .ap-w-jmp:hover { background: rgba(88, 166, 255, 0.28); color: #fff; }
.ap-where .ap-w-note-in, .ap-where .ap-w-search { width: 100%; height: 28px; padding: 0 9px; border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.12); background: rgba(0, 0, 0, 0.36); color: #fff; font: inherit; font-size: 11.5px; outline: none; }
.ap-where .ap-w-note-in:focus, .ap-where .ap-w-search:focus { border-color: #45c2b1; }
.ap-where .ap-w-row-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ap-where .ap-w-row-head .ap-w-search { width: 170px; height: 24px; font-size: 11px; }
.ap-where .ap-w-empty { font-size: 11px; color: #7f8b97; padding: 2px 2px; }
.ap-where .ap-w-hint { font-size: 10.5px; color: #95a0ac; padding: 1px 2px; }
.ap-where .ap-w-older-banner { padding: 6px 9px; border-radius: 8px; font-size: 11px; line-height: 1.38;
  color: #f7cb7c; background: rgba(243, 178, 62, 0.12); border: 1px solid rgba(243, 178, 62, 0.36); }
.ap-where .ap-wl-group { display: flex; flex-direction: column; gap: 3px; margin-top: 4px; }
.ap-where .ap-wl-ghead { font-size: 10px; font-weight: 700; color: #a7b4c0; padding: 2px 0; }
.ap-where .ap-wl-row { display: flex; align-items: center; gap: 6px; padding: 4px 7px; border-radius: 6px; background: rgba(255, 255, 255, 0.035); }
.ap-where .ap-wl-row:hover { background: rgba(255, 255, 255, 0.07); }
.ap-where .ap-wl-main { flex: 1 1 auto; min-width: 0; }
.ap-where .ap-wl-link { display: block; color: #8ec5ff; text-decoration: none; font-size: 11.5px; font-weight: 500;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ap-where .ap-wl-link:hover { text-decoration: underline; color: #b7d9ff; }
.ap-where .ap-wl-sub { font-size: 9.5px; color: #84909c; margin-top: 1px; }
.ap-where .ap-wl-acts { flex: none; display: inline-flex; gap: 4px; }
.ap-where .ap-wl-btn { height: 20px; padding: 0 6px; border-radius: 5px; font-size: 10px; font-weight: 600;
  color: #c7d0d9; background: rgba(255, 255, 255, 0.07); }
.ap-where .ap-wl-btn:hover { background: rgba(255, 255, 255, 0.16); color: #fff; }
.ap-where .ap-wm-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.ap-where .ap-wm-tile { position: relative; aspect-ratio: 4 / 3; border-radius: 7px; overflow: hidden;
  background: rgba(0, 0, 0, 0.45); border: 1px solid rgba(255, 255, 255, 0.1); padding: 0; }
.ap-where .ap-wm-tile:hover { border-color: #45c2b1; }
.ap-where .ap-wm-img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ap-where .ap-wm-play { position: absolute; right: 4px; bottom: 4px; width: 18px; height: 18px; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center; font-size: 9px; color: #fff; background: rgba(0, 0, 0, 0.72); }
.ap-where .ap-wm-tile-plain { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
  padding: 5px; background: linear-gradient(180deg, rgba(32, 39, 48, 0.92), rgba(18, 22, 28, 0.94)); }
.ap-where .ap-wm-play-center { width: 22px; height: 22px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  font-size: 10px; color: #fff; background: rgba(63, 207, 142, 0.32); border: 1px solid rgba(63, 207, 142, 0.55); }
.ap-where .ap-wm-fname { max-width: 100%; font-size: 9.5px; color: #b8c3ce; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ap-where .ap-w-more { align-self: flex-start; margin-top: 4px; height: 22px; padding: 0 9px; border-radius: 6px;
  font-size: 10.5px; font-weight: 600; color: #7fe0b3; background: rgba(42, 157, 143, 0.16); border: 1px solid rgba(69, 194, 177, 0.3); }
.ap-where .ap-w-more:hover { background: rgba(42, 157, 143, 0.3); color: #fff; }

@media (prefers-reduced-motion: reduce) {
  .ap-root, .ap-root *, .ap-strip, .ap-strip *, .ap-nav-card, .ap-toasts *, .ap-cmdbar *, .ap-builder *, .ap-where * { transition: none !important; animation: none !important; }
}
`;

/* dk-dock v5 */
// Bump DK_V on every change to this block: a running registry of the same version is never replaced.
const DK_V = 5;
function dkDock() { const cur = window.__dcDock; if (cur && cur.v >= DK_V) return cur; return (window.__dcDock = dkMake(cur)); }
function dkMake(old) {
    const STYLE_ID = "dk-dock-css", MIN_W = 280, MIN_W_MULTI = 260, DEF_W = 340, MAX_W = 640;
    const MIN_APP = 640, MIN_APP_MULTI = 480, GAP = 8, COL_GAP = 4;
    const BASE_SEL = 'div:is([class^="base_"], [class*=" base_"]):has(> div:is([class^="content_"], [class*=" content_"]))';
    const BAR_SEL = `${BASE_SEL} > div:is([class^="bar_"], [class*=" bar_"])`;
    const CONTENT_SEL = `${BASE_SEL} > div:is([class^="content_"], [class*=" content_"])`;
    const SLOTS = ["left", "right"];
    const dkClamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const prev = [];
    const prevOpen = old && typeof old.openId === "function" ? old.openId() : null;
    if (old && old.entries && typeof old.entries.entries === "function") {
        for (const [id, item] of old.entries.entries()) {
            if (item && item.el && item.el.isConnected) prev.push([id, {el: item.el, order: item.order}]);
        }
    }
    if (old && typeof old.destroy === "function") {
        try { old.destroy(); } catch (error) { /* ignore old destroy */ }
    }
    const slots = {
        left: {width: DEF_W, open: null},
        right: {width: DEF_W, open: null},
    };
    const panelSlot = {};
    try {
        const st = BdApi.Data.load("DcDock", "state");
        if (st && typeof st === "object") {
            if (typeof st.width === "number" && isFinite(st.width)) slots.right.width = dkClamp(Math.round(st.width), MIN_W_MULTI, MAX_W);
            if (typeof st.open === "string" && st.open) slots.right.open = st.open;
            if (st.slots && typeof st.slots === "object") {
                for (const k of SLOTS) {
                    const sc = st.slots[k];
                    if (sc && typeof sc === "object") {
                        if (typeof sc.width === "number" && isFinite(sc.width)) slots[k].width = dkClamp(Math.round(sc.width), MIN_W_MULTI, MAX_W);
                        if (typeof sc.open === "string" && sc.open) slots[k].open = sc.open;
                    }
                }
            }
            if (st.panelSlot && typeof st.panelSlot === "object") {
                for (const [id, s] of Object.entries(st.panelSlot)) {
                    if (s === "left" || s === "right") panelSlot[id] = s;
                }
            }
        }
    } catch (error) { /* default state */ }
    if (!slots.right.open && prevOpen) slots.right.open = prevOpen;
    const saveState = () => {
        try {
            BdApi.Data.save("DcDock", "state", {
                width: slots.right.width,
                open: slots.right.open,
                slots: {
                    left: {width: slots.left.width, open: slots.left.open},
                    right: {width: slots.right.width, open: slots.right.open},
                },
                panelSlot: Object.assign({}, panelSlot),
            });
        } catch (error) { /* ignore */ }
    };

    const entries = new Map();
    const placeholders = new Map();
    const slotDom = {};
    const curOpen = {left: null, right: null};
    let curOpenMerged = null;
    let col = null, styleEl = null, hintEl = null, hintVisible = false, hintSlot = null, hintTop = 36;
    let raf = 0, useFallback = false, lastBase = null, curW = DEF_W, lastSig = "";
    let curSlotW = {left: 0, right: 0}, curTwoCols = false, curSingleSlot = "right";
    let barObs = null, barTarget = null, mountObs = null, mountTarget = null, mountSub = null, cleanupDrag = null, destroyed = false;

    const slotOf = id => (panelSlot[id] === "left" ? "left" : "right");
    const isOverlay = W => W < MIN_APP + MIN_W + GAP;
    const canTwoCols = W => W >= MIN_APP_MULTI + MIN_W_MULTI * 2 + COL_GAP + GAP;
    const maxW = W => Math.max(MIN_W, Math.min(MAX_W, Math.floor(W * 0.45)));
    const effSingleW = (W, raw) => {
        const hi = maxW(W);
        const cap = isOverlay(W) ? hi : Math.min(hi, Math.max(MIN_W, W - MIN_APP - GAP));
        return dkClamp(Math.round(raw), MIN_W, cap);
    };
    const multiBudget = W => Math.max(MIN_W_MULTI * 2, Math.min(W - MIN_APP_MULTI - GAP, Math.floor(W * 0.65)) - COL_GAP);
    const effTwoW = W => {
        const budget = multiBudget(W);
        let wL = dkClamp(Math.round(slots.left.width), MIN_W_MULTI, MAX_W);
        let wR = dkClamp(Math.round(slots.right.width), MIN_W_MULTI, MAX_W);
        if (wL + wR > budget) {
            const scale = budget / (wL + wR);
            wL = Math.max(MIN_W_MULTI, Math.floor(wL * scale));
            wR = Math.max(MIN_W_MULTI, budget - wL);
            if (wL + wR > budget) wL = Math.max(MIN_W_MULTI, budget - wR);
        }
        return {left: wL, right: wR, total: wL + wR + COL_GAP, budget};
    };
    const topPos = () => {
        const bar = document.querySelector(BAR_SEL);
        if (bar) { const r = bar.getBoundingClientRect(); if (r.height > 0) return Math.round(r.bottom) + 4; }
        return 36;
    };
    const mountParent = () => document.querySelector('[class*="baseLayer_"]') || document.body;
    const notify = () => { try { window.dispatchEvent(new Event("dk-dock-change")); } catch (error) { /* ignore */ } };
    const firstByOrder = filterSlot => {
        let bestId = null, bestOrd = Infinity;
        for (const [id, e] of entries.entries()) {
            if (filterSlot && slotOf(id) !== filterSlot) continue;
            if (e.order < bestOrd) { bestOrd = e.order; bestId = id; }
        }
        return bestId;
    };
    const hasInSlot = filterSlot => {
        for (const id of entries.keys()) if (slotOf(id) === filterSlot) return true;
        for (const p of placeholders.values()) if (p.slot === filterSlot) return true;
        return false;
    };

    const buildCss = (w, overlay, fallback) => {
        let css = `:root{--dk-w:${w}px}\n`;
        if (!overlay) {
            if (fallback) css += `#app-mount{width:calc(100% - (var(--dk-w) + 8px))!important}\n`;
            else css += `${BASE_SEL}{padding-right:calc(var(--dk-w) + 8px)!important;box-sizing:border-box!important}\n` +
                `${BAR_SEL}{margin-right:calc(-1 * (var(--dk-w) + 8px))!important}\n`;
        }
        css += `.dk-col{position:fixed;right:4px;bottom:4px;width:var(--dk-w);z-index:100;display:flex;flex-direction:row;gap:${COL_GAP}px;box-sizing:border-box;pointer-events:none}\n` +
            `.dk-col.dk-in-body{z-index:2147482900}\n` +
            `.dk-col.dk-overlay{z-index:200}\n` +
            `.dk-col.dk-overlay.dk-in-body{z-index:2147482900}\n` +
            `.dk-slot{position:relative;flex:0 0 auto;min-width:0;height:100%;display:flex;flex-direction:column;box-sizing:border-box;pointer-events:none}\n` +
            `.dk-list{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:4px;overflow-y:auto;overflow-x:hidden;pointer-events:none;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,0.16) transparent}\n` +
            `.dk-list > .dk-item{min-width:0;box-sizing:border-box;pointer-events:auto}\n` +
            `.dk-list > .dk-open{flex:1 1 0!important;min-height:120px!important}\n` +
            `.dk-list > .dk-tab{flex:0 0 auto!important;min-height:0!important;cursor:pointer}\n` +
            `.dk-list > .dk-item.dk-tab{height:auto!important}\n` +
            `.dk-col-btn{display:none!important}\n` +
            `.dk-item.dk-can-split .dk-col-btn,.dk-item.dk-can-stack .dk-col-btn{display:inline-flex!important}\n` +
            `.dk-item.dk-can-split .dk-col-btn .dk-ico-stack,.dk-item.dk-can-stack .dk-col-btn .dk-ico-split{display:none!important}\n` +
            `.dk-handle{position:absolute;left:-4px;top:0;bottom:0;width:6px;cursor:ew-resize;z-index:10;pointer-events:auto}\n` +
            `.dk-handle::after{content:"";position:absolute;left:2px;top:8px;bottom:8px;width:2px;border-radius:1px;background:transparent;transition:background-color 120ms ease}\n` +
            `.dk-handle:hover::after,.dk-col.dk-resizing .dk-handle::after{background:var(--main-color,#2a9d8f)}\n` +
            `.dk-ph{box-sizing:border-box;border-radius:12px;background:rgba(255,255,255,0.03);border:1px dashed rgba(255,255,255,0.12);pointer-events:none}\n`;
        return css;
    };

    const onWinResize = () => {
        if (hintEl && !hintVisible) { hintEl.remove(); hintEl = null; hintSlot = null; }
        api.relayout();
    };
    const onHandleDown = (event, slotKey) => {
        if (event.button !== 0 || !col) return;
        event.preventDefault();
        const startX = event.clientX;
        const startL = curSlotW.left || slots.left.width;
        const startR = curSlotW.right || slots.right.width;
        const startSingle = curW;
        col.classList.add("dk-resizing");
        const prevCursor = document.body.style.cursor;
        document.body.style.cursor = "ew-resize";
        const move = e => {
            const W = window.innerWidth;
            const dx = startX - e.clientX;
            if (curTwoCols && canTwoCols(W)) {
                const budget = multiBudget(W);
                if (slotKey === "left") {
                    slots.left.width = dkClamp(Math.round(startL + dx), MIN_W_MULTI, Math.min(MAX_W, budget - curSlotW.right));
                } else {
                    const newR = dkClamp(Math.round(startR + dx), MIN_W_MULTI, Math.min(MAX_W, budget - MIN_W_MULTI));
                    slots.right.width = newR;
                    if (startL + newR > budget) slots.left.width = dkClamp(budget - newR, MIN_W_MULTI, MAX_W);
                    else slots.left.width = dkClamp(Math.round(startL), MIN_W_MULTI, MAX_W);
                }
            } else {
                const hi = maxW(W);
                const cap = isOverlay(W) ? hi : Math.min(hi, Math.max(MIN_W, W - MIN_APP - GAP));
                slots[curSingleSlot].width = dkClamp(Math.round(startSingle + dx), MIN_W, cap);
            }
            applyLayout(false);
        };
        const up = () => {
            cleanup();
            saveState();
            api.relayout();
        };
        const cleanup = () => {
            document.removeEventListener("mousemove", move);
            document.removeEventListener("mouseup", up);
            window.removeEventListener("blur", up);
            if (col) col.classList.remove("dk-resizing");
            document.body.style.cursor = prevCursor;
            cleanupDrag = null;
        };
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", up);
        window.addEventListener("blur", up);
        cleanupDrag = cleanup;
    };

    const ensureSlotDom = slotKey => {
        if (slotDom[slotKey]) return slotDom[slotKey];
        const wrap = document.createElement("div");
        wrap.className = "dk-slot";
        wrap.setAttribute("data-dk-slot", slotKey);
        const h = document.createElement("div");
        h.className = "dk-handle";
        h.title = "Drag to resize dock";
        h.addEventListener("mousedown", e => onHandleDown(e, slotKey));
        const l = document.createElement("div");
        l.className = "dk-list";
        wrap.appendChild(h);
        wrap.appendChild(l);
        return (slotDom[slotKey] = {wrap, handle: h, list: l});
    };

    const ensureMounted = () => {
        if (!col) {
            col = document.createElement("div");
            col.id = "dk-dock-col";
            col.className = "dk-col";
            window.addEventListener("resize", onWinResize);
        }
        const parent = mountParent();
        const inBody = parent === document.body;
        col.classList.toggle("dk-in-body", inBody);
        if (col.parentNode !== parent) parent.appendChild(col);
        if (typeof MutationObserver === "function") {
            if (!mountObs) {
                mountObs = new MutationObserver(() => {
                    if (!col) return;
                    const want = mountParent();
                    if (!col.isConnected || col.parentNode !== want) { api.relayout(); return; }
                    if (col.parentNode === document.body && document.getElementById("app-mount") !== mountSub) api.relayout();
                });
            }
            const sub = inBody ? document.getElementById("app-mount") : parent.parentNode;
            if (mountTarget !== parent || mountSub !== sub) {
                mountObs.disconnect();
                mountTarget = parent;
                mountSub = sub || null;
                mountObs.observe(parent, {childList: true});
                if (mountSub && mountSub !== parent) mountObs.observe(mountSub, {childList: true, subtree: inBody});
            }
        }
        const bar = document.querySelector(BAR_SEL);
        if (typeof ResizeObserver === "function") {
            if (!barObs) barObs = new ResizeObserver(() => api.relayout());
            if (barTarget !== bar) {
                barObs.disconnect();
                barTarget = bar || null;
                if (barTarget) barObs.observe(barTarget);
            }
        }
        if (!styleEl) styleEl = document.getElementById(STYLE_ID) || document.createElement("style");
        styleEl.id = STYLE_ID;
        if (!styleEl.isConnected) document.head.appendChild(styleEl);
    };

    const pickOpenFor = (filterSlot, cur, saved) => {
        const hasEntry = id => !!(id && entries.has(id) && (!filterSlot || slotOf(id) === filterSlot));
        const hasPh = id => !!(id && placeholders.has(id) && (!filterSlot || placeholders.get(id).slot === filterSlot));
        if (hasEntry(cur) || hasPh(cur)) return cur;
        if (hasEntry(saved)) return saved;
        const first = firstByOrder(filterSlot);
        if (first) return first;
        for (const [id, p] of placeholders.entries()) {
            if ((!filterSlot || p.slot === filterSlot) && p.wasOpen) return id;
        }
        for (const [id, p] of placeholders.entries()) {
            if (!filterSlot || p.slot === filterSlot) return id;
        }
        return null;
    };

    const syncList = (listEl, filterSlot, openId) => {
        const items = [];
        for (const [id, e] of entries.entries()) {
            if (filterSlot && slotOf(id) !== filterSlot) continue;
            const isOpen = id === openId;
            e.el.classList.toggle("dk-open", isOpen);
            e.el.classList.toggle("dk-tab", !isOpen);
            items.push({order: e.order, el: e.el, isOpen});
        }
        for (const [id, p] of placeholders.entries()) {
            if (filterSlot && p.slot !== filterSlot) continue;
            const isOpen = id === openId;
            p.el.classList.toggle("dk-open", isOpen);
            p.el.classList.toggle("dk-tab", !isOpen);
            items.push({order: p.order, el: p.el, isOpen});
        }
        items.sort((a, b) => (a.isOpen === b.isOpen ? a.order - b.order : a.isOpen ? -1 : 1));
        const keep = new Set(items.map(it => it.el));
        for (const child of Array.from(listEl.children)) if (!keep.has(child)) child.remove();
        items.forEach((it, i) => {
            const at = listEl.children[i];
            if (at !== it.el) listEl.insertBefore(it.el, at || null);
        });
    };

    const syncChildren = (twoCols, wantTwo, singleSlot, canTwo) => {
        if (!col) return;
        const visibleSlots = twoCols ? SLOTS : [singleSlot];
        for (const k of SLOTS) {
            if (!visibleSlots.includes(k) && slotDom[k] && slotDom[k].wrap.parentNode === col) {
                slotDom[k].wrap.remove();
            }
        }
        visibleSlots.forEach((k, idx) => {
            const sd = ensureSlotDom(k);
            const at = col.children[idx];
            if (at !== sd.wrap) col.insertBefore(sd.wrap, at || null);
            const wStr = (twoCols ? curSlotW[k] : curW) + "px";
            if (sd.wrap.style.width !== wStr) sd.wrap.style.width = wStr;
        });
        if (twoCols) {
            curOpenMerged = null;
            for (const k of SLOTS) {
                curOpen[k] = pickOpenFor(k, curOpen[k], slots[k].open);
                syncList(slotDom[k].list, k, curOpen[k]);
            }
        } else if (wantTwo) {
            const fallbackSaved = curOpen.right || curOpen.left || slots.right.open || slots.left.open;
            curOpenMerged = pickOpenFor(null, curOpenMerged, fallbackSaved);
            syncList(slotDom[singleSlot].list, null, curOpenMerged);
        } else {
            curOpenMerged = null;
            curOpen[singleSlot] = pickOpenFor(singleSlot, curOpen[singleSlot], slots[singleSlot].open);
            syncList(slotDom[singleSlot].list, singleSlot, curOpen[singleSlot]);
        }
        let leftEntries = 0, rightEntries = 0;
        for (const id of entries.keys()) { if (slotOf(id) === "left") leftEntries++; else rightEntries++; }
        for (const [id, e] of entries.entries()) {
            let act = null, tip = "";
            if (entries.size >= 2 && canTwo) {
                const s = slotOf(id);
                const same = s === "left" ? leftEntries : rightEntries;
                const other = entries.size - same;
                if (same === 1 && other >= 1) {
                    act = "stack";
                    tip = "Stack into one column";
                } else {
                    act = "split";
                    tip = other === 0 ? "Dock beside in its own column" : "Move to other column";
                }
            }
            e.el.classList.toggle("dk-can-split", act === "split");
            e.el.classList.toggle("dk-can-stack", act === "stack");
            if (tip) {
                const btn = e.el.querySelector(".dk-col-btn");
                if (btn && btn.title !== tip) {
                    btn.title = tip;
                    btn.setAttribute("aria-label", tip);
                }
            }
        }
    };

    const teardown = () => {
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        if (cleanupDrag) cleanupDrag();
        window.removeEventListener("resize", onWinResize);
        if (barObs) { barObs.disconnect(); barObs = null; barTarget = null; }
        if (mountObs) { mountObs.disconnect(); mountObs = null; mountTarget = null; mountSub = null; }
        if (col) { col.remove(); col = null; }
        delete slotDom.left; delete slotDom.right;
        hintVisible = false; hintSlot = null;
        if (hintEl) { hintEl.remove(); hintEl = null; }
        const s = styleEl || document.getElementById(STYLE_ID);
        if (s) s.remove();
        styleEl = null; lastBase = null; useFallback = false;
        curOpen.left = null; curOpen.right = null; curOpenMerged = null;
        curSlotW = {left: 0, right: 0}; curTwoCols = false;
        document.documentElement.classList.remove("dk-overlay");
        if (lastSig !== "") { lastSig = ""; notify(); }
    };

    const applyLayout = doPrune => {
        if (destroyed) return;
        if (col && !col.isConnected && (entries.size || placeholders.size)) ensureMounted();
        if (doPrune) {
            for (const [id, e] of Array.from(entries.entries())) {
                if (!e.el || !e.el.isConnected) {
                    const s = slotOf(id);
                    entries.delete(id);
                    if (curOpen[s] === id) curOpen[s] = null;
                    if (curOpenMerged === id) curOpenMerged = null;
                }
            }
        }
        if (!entries.size && !placeholders.size) { teardown(); return; }
        ensureMounted();
        const W = window.innerWidth;
        const hasLeft = hasInSlot("left");
        const hasRight = hasInSlot("right");
        const wantTwo = hasLeft && hasRight;
        const canTwo = canTwoCols(W);
        const twoCols = wantTwo && canTwo;
        const singleSlot = (!hasRight && hasLeft) ? "left" : "right";
        curTwoCols = twoCols;
        curSingleSlot = singleSlot;
        let overlay = false;
        if (twoCols) {
            const two = effTwoW(W);
            curSlotW = {left: two.left, right: two.right};
            curW = two.total;
            overlay = false;
        } else {
            overlay = isOverlay(W);
            const w = effSingleW(W, slots[singleSlot].width);
            curSlotW = {left: singleSlot === "left" ? w : 0, right: singleSlot === "right" ? w : 0};
            curW = w;
        }
        syncChildren(twoCols, wantTwo, singleSlot, canTwo);
        const top = topPos();
        const topStr = top + "px";
        if (col.style.top !== topStr) col.style.top = topStr;
        col.classList.toggle("dk-overlay", overlay);
        document.documentElement.classList.toggle("dk-overlay", overlay);
        const base = document.querySelector(BASE_SEL);
        if (base !== lastBase) { lastBase = base; useFallback = false; }
        let css = buildCss(curW, overlay, useFallback);
        if (styleEl.textContent !== css) styleEl.textContent = css;
        if (!overlay && !useFallback) {
            const content = document.querySelector(CONTENT_SEL);
            if (content) {
                const cr = content.getBoundingClientRect(), dr = col.getBoundingClientRect();
                if (cr.width > 0 && dr.width > 0 && cr.right > dr.left + 1) {
                    useFallback = true;
                    css = buildCss(curW, overlay, true);
                    if (styleEl.textContent !== css) styleEl.textContent = css;
                }
            }
        }
        const sig = `${curW}|${curSlotW.left}|${curSlotW.right}|${top}|${overlay ? 1 : 0}|${entries.size}|${curOpen.left || ""}|${curOpen.right || ""}|${curOpenMerged || ""}`;
        if (sig !== lastSig) {
            lastSig = sig;
            if (hintEl && !hintVisible) { hintEl.remove(); hintEl = null; hintSlot = null; }
            notify();
        }
    };

    const api = {
        v: DK_V,
        entries,
        attach(id, opts) {
            if (destroyed || !opts || !opts.el) return;
            const el = opts.el;
            const order = typeof opts.order === "number" && isFinite(opts.order) ? opts.order : 50;
            const wasInCol = entries.has(id);
            let slotChanged = false;
            if (opts.slot === "left" || opts.slot === "right") {
                if (panelSlot[id] !== opts.slot) { panelSlot[id] = opts.slot; slotChanged = true; }
            }
            const s = slotOf(id);
            const ph = placeholders.get(id);
            if (ph) {
                clearTimeout(ph.timer);
                placeholders.delete(id);
            }
            entries.set(id, {el, order});
            ensureMounted();
            el.classList.add("dk-item");
            if (ph && ph.el && ph.el.parentNode) ph.el.parentNode.replaceChild(el, ph.el);
            if (ph) {
                if (ph.wasOpen) { curOpen[s] = id; if (curOpenMerged !== null) curOpenMerged = id; }
            } else if (!wasInCol) {
                if (opts.restore) {
                    if (slots[s].open && id === slots[s].open) curOpen[s] = id;
                    else if (!curOpen[s]) curOpen[s] = id;
                    else if (!slots[s].open && entries.has(curOpen[s]) && slotOf(curOpen[s]) === s && order < entries.get(curOpen[s]).order) curOpen[s] = id;
                } else {
                    curOpen[s] = id;
                    slots[s].open = id;
                    if (!curTwoCols && hasInSlot("left") && hasInSlot("right")) curOpenMerged = id;
                    saveState();
                    slotChanged = false;
                }
            }
            if (slotChanged) saveState();
            applyLayout(false);
            api.relayout();
        },
        open(id) {
            if (destroyed || !entries.has(id)) return;
            const s = slotOf(id);
            const merged = !curTwoCols && hasInSlot("left") && hasInSlot("right");
            if (!merged && curOpen[s] === id && slots[s].open === id) return;
            if (merged && curOpenMerged === id && curOpen[s] === id && slots[s].open === id) return;
            curOpen[s] = id;
            slots[s].open = id;
            if (merged) curOpenMerged = id;
            saveState();
            applyLayout(false);
            api.relayout();
        },
        openId(slot) {
            if (slot === "left" || slot === "right") {
                const id = curOpen[slot];
                return id && ((entries.has(id) && slotOf(id) === slot) || (placeholders.has(id) && placeholders.get(id).slot === slot)) ? id : null;
            }
            if (curOpenMerged && (entries.has(curOpenMerged) || placeholders.has(curOpenMerged))) return curOpenMerged;
            for (const s of ["right", "left"]) {
                const id = api.openId(s);
                if (id) return id;
            }
            return null;
        },
        slotOf(id) { return slotOf(id); },
        moveToSlot(id, targetSlot) {
            if (destroyed || !entries.has(id)) return;
            if (targetSlot !== "left" && targetSlot !== "right") return;
            const oldSlot = slotOf(id);
            if (oldSlot === targetSlot) { api.open(id); return; }
            panelSlot[id] = targetSlot;
            curOpen[targetSlot] = id;
            slots[targetSlot].open = id;
            if (curOpen[oldSlot] === id) {
                curOpen[oldSlot] = firstByOrder(oldSlot);
                if (curOpen[oldSlot]) slots[oldSlot].open = curOpen[oldSlot];
            }
            saveState();
            applyLayout(false);
            api.relayout();
        },
        toggleColumn(id) {
            if (destroyed || !entries.has(id)) return;
            api.moveToSlot(id, slotOf(id) === "right" ? "left" : "right");
        },
        dropZone(clientX) {
            const W = window.innerWidth;
            if (clientX >= W - 24) return "right";
            if (col && col.isConnected && canTwoCols(W)) {
                const r = col.getBoundingClientRect();
                if (r.width > 0 && clientX >= r.left - 28 && clientX <= r.left + 20) return "left";
            }
            return null;
        },
        detach(id) {
            if (destroyed) return;
            const s = slotOf(id);
            const ph = placeholders.get(id);
            if (ph) {
                clearTimeout(ph.timer);
                placeholders.delete(id);
                if (ph.el) ph.el.remove();
            }
            const e = entries.get(id);
            entries.delete(id);
            if (e && e.el) {
                e.el.classList.remove("dk-item", "dk-open", "dk-tab", "dk-can-split", "dk-can-stack");
                e.el.style.flex = "";
                e.el.style.minHeight = "";
                if (col && col.contains(e.el)) document.body.appendChild(e.el);
            }
            if (curOpen[s] === id) {
                curOpen[s] = firstByOrder(s);
                if (curOpen[s]) { slots[s].open = curOpen[s]; saveState(); }
            }
            if (curOpenMerged === id) curOpenMerged = firstByOrder(null);
            if (!entries.size && !placeholders.size) teardown();
            else { applyLayout(false); api.relayout(); }
        },
        release(id, ms = 1500) {
            if (destroyed) return;
            const e = entries.get(id);
            if (!e) return;
            const s = slotOf(id);
            const merged = !curTwoCols && hasInSlot("left") && hasInSlot("right");
            const wasOpen = merged ? curOpenMerged === id : curOpen[s] === id;
            entries.delete(id);
            const h = e.el ? Math.max(0, Math.round(e.el.getBoundingClientRect().height)) : 0;
            const phEl = document.createElement("div");
            phEl.className = "dk-ph " + (wasOpen ? "dk-open" : "dk-tab");
            phEl.setAttribute("data-dk-ph", String(id));
            if (!wasOpen && h > 0) phEl.style.height = h + "px";
            if (e.el) {
                const parentList = e.el.parentNode && e.el.parentNode.classList && e.el.parentNode.classList.contains("dk-list") ? e.el.parentNode : null;
                e.el.classList.remove("dk-item", "dk-open", "dk-tab", "dk-can-split", "dk-can-stack");
                e.el.style.flex = "";
                e.el.style.minHeight = "";
                if (parentList) parentList.replaceChild(phEl, e.el);
            }
            const prevPh = placeholders.get(id);
            if (prevPh) { clearTimeout(prevPh.timer); if (prevPh.el) prevPh.el.remove(); }
            const rec = {el: phEl, order: e.order, slot: s, wasOpen, timer: 0};
            rec.timer = setTimeout(() => {
                if (placeholders.get(id) !== rec) return;
                placeholders.delete(id);
                phEl.remove();
                if (curOpen[s] === id) {
                    curOpen[s] = firstByOrder(s);
                    if (curOpen[s]) { slots[s].open = curOpen[s]; saveState(); }
                }
                if (curOpenMerged === id) curOpenMerged = firstByOrder(null);
                if (!entries.size && !placeholders.size) teardown();
                else { applyLayout(false); api.relayout(); }
            }, ms);
            placeholders.set(id, rec);
        },
        has(id) { return entries.has(id); },
        width() { return (entries.size || placeholders.size) ? curW : 0; },
        rect() { return col && col.isConnected ? col.getBoundingClientRect() : null; },
        hint(on, slot) {
            if (destroyed) return;
            if (!on) {
                hintVisible = false;
                hintSlot = null;
                if (hintEl) hintEl.style.display = "none";
                return;
            }
            const target = slot === "left" ? "left" : "right";
            if (hintVisible && hintSlot === target && hintEl && hintEl.isConnected) return;
            const W = window.innerWidth;
            let rightPx = 4, w = effSingleW(W, slots.right.width);
            if (target === "left" && col && col.isConnected && canTwoCols(W)) {
                const two = effTwoW(W);
                const rW = curSlotW.right > 0 ? curSlotW.right : two.right;
                rightPx = 4 + rW + COL_GAP;
                w = dkClamp(slots.left.width, MIN_W_MULTI, Math.max(MIN_W_MULTI, two.budget - rW));
            } else if (curTwoCols && curSlotW.right > 0) {
                w = curSlotW.right;
            }
            if (!hintEl) {
                hintEl = document.createElement("div");
                hintEl.className = "dk-hint";
                hintTop = topPos();
                hintEl.style.cssText = `position:fixed;top:${hintTop}px;right:${rightPx}px;bottom:4px;width:${w}px;pointer-events:none;z-index:2147482999;` +
                    `border-radius:12px;border:2px dashed rgba(69,194,177,0.75);background:rgba(42,157,143,0.12);` +
                    `box-shadow:inset 0 0 24px rgba(69,194,177,0.22),0 0 18px rgba(42,157,143,0.28);box-sizing:border-box;`;
                mountParent().appendChild(hintEl);
            } else {
                hintEl.style.right = rightPx + "px";
                hintEl.style.width = w + "px";
                hintEl.style.display = "";
                if (!hintEl.isConnected) mountParent().appendChild(hintEl);
            }
            hintEl.setAttribute("data-dk-hint-slot", target);
            hintVisible = true;
            hintSlot = target;
        },
        relayout() {
            if (destroyed || raf) return;
            raf = requestAnimationFrame(() => { raf = 0; applyLayout(true); });
        },
        destroy() {
            destroyed = true;
            for (const p of placeholders.values()) { clearTimeout(p.timer); if (p.el) p.el.remove(); }
            placeholders.clear();
            teardown();
        },
    };
    for (const [id, item] of prev) api.attach(id, {el: item.el, order: item.order, restore: true});
    return api;
}
/* end dk-dock */
