/**
 * @name ChannelPanes
 * @author CCDM
 * @version 1.5.0
 * @description Open extra channels, threads or DMs as side-by-side chat columns to the right of the main chat. Right-click a channel → Open in pane, or Alt+click it in the sidebar.
 */

const DEBUG = false;           // test hook: runs named test actions from $BD_PANES_DEBUG_DIR/cmd.json. Ship false.
const DEBUG_DIR = (typeof process !== "undefined" && process.env && process.env.BD_PANES_DEBUG_DIR) || "";
const MAX_PANES = 3;           // extra panes; opening a 4th replaces the least recently focused one
const DRAG_EVENTS = ["dragenter", "dragover", "dragleave", "drop"];
const MIN_W = 280, DEFAULT_W = 420;
const MIN_MAIN = 360;          // the main chat keeps at least this width; older panes hide to make room
const POLL_MS = 700;           // re-check Discord's layout this often (views come and go without events)
const MARGIN_THROTTLE_MS = 100; // while dragging a divider, reflow the main chat at most this often
const Z = 90;                  // above the chat, below Discord's popout layer and UsagePanel / HealthPanel
const FILL_GRACE_MS = 2000;    // a pane's box that is still empty this soon after it appeared may be waiting for Discord to fill in the draft
const CHAT_MISSES = 8;         // polls with a chat on screen but no chat component before giving up
const CHAT_TYPES = new Set([0, 1, 2, 3, 5, 10, 11, 12, 13]); // channel types that have a message list
const THREAD_TYPES = new Set([10, 11, 12]);
const IS_MAC = /Mac/.test(navigator.platform);
const MENU_ITEM_ID = "cp-open-in-pane";
// Ways to make room for the panes, tried in order until the page container's right edge actually moves.
const SHRINK_RULES = [
    (content, page, px) => content + " { padding-right: " + px + "px !important; box-sizing: border-box !important; }",
    (content, page, px) => page + " { margin-right: " + px + "px !important; }",
    // last resort: a fixed width for the page container (its 100% would include the sidebar next to it)
    (content, page, px, width) => page + " { flex: 0 0 auto !important; min-width: 0 !important; width: " + width + "px !important; max-width: " + width + "px !important; }",
];

module.exports = class ChannelPanes {
    constructor() {
        this.panes = [];           // oldest (left) to newest (right): {id, width, focusedAt, el, body, root, ...}
        this.pending = [];         // saved panes whose channel is not loaded yet
        this.chat = null;          // {type, inputType}: Discord's chat component, cached once a chat is on screen
        this.tokens = null;        // {content, page}: hashed class names of the containers the main chat lives in
        this.root = null;
        this.focusedId = null;     // pane showing the focus ring
        this.marginPx = 0;         // margin currently applied to the main chat's page container
        this.unpatches = [];
        this.menuHandlers = {};
        this.observed = [];
        this.minMain = MIN_MAIN;
        this.shrinkMode = 0;       // index into SHRINK_RULES that works in this Discord build   // DEBUG may lower it to test on a narrow window
        this.onResize = () => this.scheduleLayout();
        this.onKeyCapture = event => this.keyCapture(event);
        this.onRootKey = event => { if (event.key === "Escape") event.stopPropagation(); };
        this.onAltClick = event => this.altClick(event);
        this.onPointer = event => this.pointerCapture(event);
        this.onDrag = event => this.dragCapture(event);
        this.onChannels = () => this.channelsChanged();
    }

    start() {
        if (this.root || this.sidebarButton || this.pollTimer) this.stop(); // started twice: undo the first one fully
        this.startSidebarToggle();
        this.shrinkMode = 0;
        this.disabled = false;
        this.toasted = false;
        this.chatMisses = 0;
        try {
            this.findModules();
            if (!this.stores.ChannelStore || !BdApi.ReactDOM || typeof BdApi.ReactDOM.createRoot !== "function") {
                this.disable("Discord's channel store was not found");
            } else {
                BdApi.DOM.addStyle("ChannelPanes", CSS);
                this.root = el("div", "cp-root");
                this.root.style.zIndex = String(Z);
                this.root.addEventListener("keydown", this.onRootKey);
                this.root.addEventListener("input", () => this.draftSoon(), true);
                this.root.addEventListener("click", event => this.rootClick(event));
                this.root.addEventListener("mousedown", event => this.rootMouseDown(event));
                document.body.appendChild(this.root);
                window.addEventListener("resize", this.onResize);
                window.addEventListener("keydown", this.onKeyCapture, true);
                document.addEventListener("click", this.onAltClick, true);
                document.addEventListener("mousedown", this.onAltClick, true);
                document.addEventListener("pointerdown", this.onPointer, true);
                for (const type of DRAG_EVENTS) window.addEventListener(type, this.onDrag, true);
                this.stores.ChannelStore.addChangeListener(this.onChannels);
                this.channelListener = true;
                this.observer = typeof ResizeObserver === "function" ? new ResizeObserver(this.onResize) : null;
                this.patchMenus();
                this.restore();
                this.poll();
                this.pollTimer = setInterval(() => this.poll(), POLL_MS);
            }
        } catch (error) {
            console.error("[ChannelPanes] start failed", error);
            this.disable("could not start");
        }
        if (DEBUG) this.startDebug();
    }

    stop() {
        this.stopSidebarToggle();
        this.teardown();
        if (this.debugTimer) clearInterval(this.debugTimer);
        this.debugTimer = 0;
    }

    // Removes everything start() added. The saved pane list is kept for the next start.
    teardown() {
        this.syncDrafts();
        clearTimeout(this.draftTimer);
        this.draftTimer = 0;
        clearInterval(this.pollTimer);
        this.pollTimer = 0;
        clearTimeout(this.priorityTimer);
        clearTimeout(this.marginTimer);
        this.priorityTimer = this.marginTimer = 0;
        if (this.layoutRaf) cancelAnimationFrame(this.layoutRaf);
        this.layoutRaf = 0;
        if (this.cleanupPointer) this.cleanupPointer();
        if (this.observer) this.observer.disconnect();
        this.observer = null;
        this.observed = [];
        window.removeEventListener("resize", this.onResize);
        window.removeEventListener("keydown", this.onKeyCapture, true);
        document.removeEventListener("click", this.onAltClick, true);
        document.removeEventListener("mousedown", this.onAltClick, true);
        document.removeEventListener("pointerdown", this.onPointer, true);
        for (const type of DRAG_EVENTS) window.removeEventListener(type, this.onDrag, true);
        this.dropMark(null);
        if (this.channelListener && this.stores && this.stores.ChannelStore) {
            try { this.stores.ChannelStore.removeChangeListener(this.onChannels); } catch (error) { /* store gone */ }
        }
        this.channelListener = false;
        for (const unpatch of this.unpatches) { try { unpatch(); } catch (error) { /* already gone */ } }
        this.unpatches = [];
        this.menuHandlers = {};
        for (const pane of this.panes) this.unmount(pane);
        this.panes = [];
        this.pending = [];
        this.focusedId = null;
        if (this.root) this.root.remove();
        this.root = null;
        BdApi.DOM.removeStyle("ChannelPanes-layout");
        BdApi.DOM.removeStyle("ChannelPanes-try"); // DEBUG CSS trials
        BdApi.DOM.removeStyle("ChannelPanes");
        this.marginPx = 0;
        this.dragging = false;
    }

    // Something Discord-side is missing: say so once and stay out of the way.
    disable(reason) {
        this.teardown();
        this.disabled = true;
        if (this.toasted) return;
        this.toasted = true;
        try { BdApi.UI.showToast("ChannelPanes: " + reason + ". Panes are off.", {type: "warning"}); } catch (error) { /* no toast API */ }
    }

    findModules() {
        const W = BdApi.Webpack;
        const store = name => { try { return W.getStore(name) || null; } catch (error) { return null; } };
        this.stores = {};
        for (const name of ["ChannelStore", "GuildStore", "UserStore", "MessageStore", "DraftStore", "SelectedChannelStore"]) this.stores[name] = store(name);
        try { this.messageActions = W.getByKeys("fetchMessages", "sendMessage") || null; } catch (error) { this.messageActions = null; }
        try { this.draftActions = W.getByKeys("saveDraft", "clearDraft") || null; } catch (error) { this.draftActions = null; }
        try { this.uploadActions = W.getByKeys("addFiles", "clearAll") || null; } catch (error) { this.uploadActions = null; }
    }

    // ---- Discord's chat component ---------------------------------------
    // The chat column is rendered by a component whose props are exactly {channel, guild, chatInputType}.
    // Found by walking up the React fiber from the main chat; rendering it with another channel gives a live chat.
    mainChat() {
        for (const node of document.querySelectorAll('main[class*="chatContent"]')) if (!this.root || !this.root.contains(node)) return node;
        return null;
    }

    captureChat() {
        const main = this.mainChat();
        if (!main) return false;
        const found = findChatFiber(main);
        if (!found) {
            if (++this.chatMisses >= CHAT_MISSES) this.disable("Discord's chat component was not found (Discord may have updated)");
            return false;
        }
        this.chatMisses = 0;
        this.chat = {type: found.type, inputType: found.props.chatInputType};
        return true;
    }

    // ---- layout -----------------------------------------------------------
    // Panes are a fixed column block over the right end of Discord's content area; the main chat's page
    // container gets a matching margin-right (a style rule, so Discord re-renders keep it and stop() undoes it).
    findLayout() {
        if (this.tokens) {
            const page = document.querySelector("." + this.tokens.content + " > ." + this.tokens.page);
            if (page) return {page, content: page.parentElement};
        }
        const main = this.mainChat();
        for (let node = main && main.parentElement; node && node.parentElement; node = node.parentElement) {
            const page = token(node, "page_"), content = token(node.parentElement, "content_");
            if (page && content) {
                this.tokens = {page, content};
                return {page: node, content: node.parentElement};
            }
        }
        return null;
    }

    // True while another app layer (user settings and the like) covers the base layer.
    layerHidden(layout) {
        const layer = layout.content.closest('[class*="layer_"]');
        if (!layer) return false;
        if (layer.getAttribute("aria-hidden") === "true") return true;
        const style = getComputedStyle(layer);
        if (style.visibility === "hidden" || style.display === "none") return true;
        const rect = layout.page.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return true;
        const hit = document.elementFromPoint(rect.left + 24, rect.top + rect.height / 2);
        const hitLayer = hit && hit.closest('[class*="layer_"]');
        return !!(hitLayer && hitLayer !== layer && hitLayer.parentElement === layer.parentElement);
    }

    scheduleLayout() {
        if (this.layoutRaf || !this.root) return;
        this.layoutRaf = requestAnimationFrame(() => { this.layoutRaf = 0; this.layout(); });
    }

    layout() {
        if (!this.root) return;
        const layout = this.panes.length ? this.findLayout() : null;
        if (!layout || this.layerHidden(layout)) {
            this.setOn(false);
            if (!this.panes.length) { this.applyMargin(0); this.shrinkMode = 0; }
            return;
        }
        this.observe(layout);
        const cr = layout.content.getBoundingClientRect(), pr = layout.page.getBoundingClientRect();
        this.avail = Math.max(0, cr.right - pr.left);
        const fit = fitPanes(this.panes.map(pane => pane.width), this.avail, this.minMain, MIN_W);
        let total = 0;
        this.panes.forEach((pane, i) => {
            pane.hidden = !fit.shown[i];
            pane.el.classList.toggle("cp-hidden", pane.hidden);
            pane.shownWidth = pane.hidden ? 0 : fit.widths[i];
            if (!pane.hidden) setStyle(pane.el, "width", fit.widths[i] + "px");
            total += pane.shownWidth;
        });
        if (!total) { this.setOn(false); this.applyMargin(0); return; }
        setStyle(this.root, "left", Math.round(cr.right - total) + "px");
        setStyle(this.root, "top", Math.round(pr.top) + "px");
        setStyle(this.root, "width", total + "px");
        setStyle(this.root, "height", Math.round(pr.height) + "px");
        this.setOn(true);
        const now = performance.now();
        if (this.dragging && now - (this.marginAt || 0) < MARGIN_THROTTLE_MS) { this.scheduleMarginCatchUp(); return; }
        this.marginAt = now;
        this.pageWidth = Math.max(0, Math.round(cr.right - total - pr.left));
        this.applyMargin(total);
        // Check the main chat really made room; Discord's layout changes now and then, so step to the next way of shrinking it.
        const edge = cr.right - total + 1;
        while (layout.page.getBoundingClientRect().right > edge && this.shrinkMode < SHRINK_RULES.length - 1) {
            this.shrinkMode++;
            this.marginPx = -1;
            this.applyMargin(total);
        }
    }

    scheduleMarginCatchUp() {
        if (this.marginTimer) return;
        this.marginTimer = setTimeout(() => { this.marginTimer = 0; this.layout(); }, MARGIN_THROTTLE_MS);
    }

    applyMargin(px) {
        const key = px > 0 && this.shrinkMode === SHRINK_RULES.length - 1 ? px + "/" + this.pageWidth : px; // the last rule depends on the page width too
        if (key === this.marginPx) return;
        this.marginPx = key;
        if (px > 0 && this.tokens) {
            BdApi.DOM.addStyle("ChannelPanes-layout", SHRINK_RULES[this.shrinkMode]("." + this.tokens.content, "." + this.tokens.content + " > ." + this.tokens.page, px, this.pageWidth));
        } else {
            BdApi.DOM.removeStyle("ChannelPanes-layout");
        }
    }

    setOn(on) { if (this.root && this.root.classList.contains("cp-on") !== on) this.root.classList.toggle("cp-on", on); }

    observe(layout) {
        if (!this.observer || (this.observed[0] === layout.content && this.observed[1] === layout.page)) return;
        this.observer.disconnect();
        this.observer.observe(layout.content);
        this.observer.observe(layout.page);
        this.observed = [layout.content, layout.page];
    }

    // ---- drafts ----------------------------------------------------------
    // Discord does not save what is typed in a pane's message box as that channel's draft (it does for the
    // main chat). We do it instead, so the text survives a plugin reload, closing the pane and a restart:
    // Discord fills a message box from the saved draft when it mounts.
    syncDrafts() {
        if (!this.panes) return;
        for (const pane of this.panes) this.syncPane(pane);
    }

    syncPane(pane) {
        const actions = this.draftActions, store = this.stores && this.stores.DraftStore;
        if (!actions || !store) return;
        try {
            const box = pane.body && pane.body.querySelector('form [class*="channelTextArea"] [role="textbox"][contenteditable="true"]');
            if (!box) return;
            if (box !== pane.box) { pane.box = box; pane.boxSince = Date.now(); pane.lastDraft = undefined; } // a new box (first mount, retry)
            const text = draftText(box), stored = store.getDraft(pane.id, 0) || "";
            if (pane.lastDraft === undefined) {
                // Discord fills a freshly mounted box from the saved draft. Until it has (or the grace time is over),
                // an empty box means "not filled yet", not "cleared". Anything else is compared with the saved draft,
                // so text typed before this first look is saved too.
                if (!text && stored && Date.now() - pane.boxSince < FILL_GRACE_MS) return;
                pane.lastDraft = stored;
            }
            if (text === pane.lastDraft) return;
            pane.lastDraft = text;
            if (stored === text) return;
            if (text) actions.saveDraft(pane.id, text, 0); else actions.clearDraft(pane.id, 0);
        } catch (error) { /* never let draft saving break a pane */ }
    }

    draftSoon() {
        clearTimeout(this.draftTimer);
        this.draftTimer = setTimeout(() => this.syncDrafts(), 400);
    }

    poll() {
        if (document.hidden) return; // nothing to type or lay out while the window is hidden; stop() still syncs drafts
        this.syncDrafts();
        if (this.disabled || !this.root) return;
        if (!this.chat && this.captureChat()) for (const pane of this.panes) if (pane.waiting) this.renderPane(pane);
        if (this.disabled) return;
        if (this.pending.length) this.resolvePending();
        if (this.panes.length || this.root.classList.contains("cp-on")) this.layout();
    }

    // Widest a pane can be dragged: leaves the main chat MIN_MAIN and keeps the other shown panes.
    maxWidth(pane) {
        let others = 0;
        for (const other of this.panes) if (other !== pane && !other.hidden) others += other.shownWidth || 0;
        return Math.max(MIN_W, (this.avail || window.innerWidth) - this.minMain - others);
    }

    // ---- panes ------------------------------------------------------------
    canOpen(channel) { return !!channel && CHAT_TYPES.has(channel.type); }

    byId(id) { return this.panes.find(pane => pane.id === id) || null; }

    // ---- file drops -------------------------------------------------------
    // Discord's own drop zone belongs to the main chat and listens on <body>, so a file dragged over a pane
    // would be attached to the main channel. Drags that are over a pane are caught here first (window,
    // capture phase), kept away from Discord, and the files are attached to that pane's channel instead.
    dragCapture(event) {
        if (promptPadOpen()) { this.dropMark(null); return; } // PromptPad covers the window and refuses files itself
        const transfer = event.dataTransfer;
        // By position, not by event target: once the drag has passed over the main chat, Discord's own
        // full-window drop overlay is on top and would otherwise swallow every later event.
        const pane = this.paneAt(event.clientX, event.clientY);
        if (!pane || !transfer || !Array.from(transfer.types || []).includes("Files") || !this.uploadActions) {
            if (event.type !== "dragleave") this.dropMark(null);
            return;
        }
        event.stopPropagation();
        if (event.type === "dragleave") return;   // the mark follows dragover; it times out when the drag leaves
        event.preventDefault();
        if (event.type !== "drop") { transfer.dropEffect = "copy"; this.dropMark(pane); return; }
        this.dropMark(null);
        const files = Array.from(transfer.files || []);
        if (!files.length) return;
        try {
            this.uploadActions.addFiles({files: files.map(file => ({file, platform: 1})), channelId: pane.id, draftType: 0, showLargeMessageDialog: false});
            this.focusPane(pane);
            const box = pane.body.querySelector('form [class*="channelTextArea"] [role="textbox"][contenteditable="true"]');
            if (box) setTimeout(() => { try { box.focus(); } catch (error) { /* box gone */ } }, 60);
        } catch (error) {
            try { BdApi.UI.showToast("ChannelPanes: could not attach the file to this pane", {type: "error"}); } catch (e) { /* no toast API */ }
        }
    }

    paneAt(x, y) {
        for (const pane of this.panes || []) {
            if (!pane.el || pane.hidden) continue;
            const rect = pane.el.getBoundingClientRect();
            if (rect.width > 0 && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) return this.coveredAt(x, y) ? null : pane;
        }
        return null;
    }

    // Something above the panes at this point (a Discord modal, an image viewer, another plugin's panel)?
    // Discord's own drop overlay does not count: it spreads over the whole window during any file drag.
    coveredAt(x, y) {
        if (typeof document.elementsFromPoint !== "function") return false;
        for (const node of document.elementsFromPoint(x, y)) {
            if (this.root && this.root.contains(node)) return false;
            if (node.closest('[class*="uploadArea_"]')) continue;
            return true;
        }
        return false;
    }

    dropMark(pane) {
        clearTimeout(this.dropTimer);
        for (const other of this.panes || []) if (other.el) other.el.classList.toggle("cp-drop", other === pane);
        document.documentElement.toggleAttribute("data-cp-drop", !!pane);   // hides Discord's own drop overlay while over a pane
        if (pane) this.dropTimer = setTimeout(() => this.dropMark(null), 700);   // a drag that leaves the window sends no dragleave
    }

    paneOf(node) {
        const paneEl = node && node.closest && node.closest(".cp-pane");
        return paneEl && this.root && this.root.contains(paneEl) ? this.byId(paneEl.getAttribute("data-cp-id")) : null;
    }

    // Opens a channel in a pane (or focuses the pane already showing it). Returns the pane.
    open(id) {
        if (this.disabled || !this.root) return null;
        id = String(id);
        const channel = this.stores.ChannelStore.getChannel(id);
        if (!this.canOpen(channel)) {
            toast(channel ? "This channel has no chat to show in a pane" : "Channel not found");
            return null;
        }
        const existing = this.byId(id);
        if (existing) {
            this.focusPane(existing);
            if (existing.hidden) toast("That pane is hidden: the window is too narrow for it");
            return existing;
        }
        let index = this.panes.length;
        if (this.panes.length >= MAX_PANES) {
            const stale = this.panes.reduce((a, b) => (a.focusedAt <= b.focusedAt ? a : b));
            index = this.panes.indexOf(stale);
            this.removePane(stale);
        }
        const pane = this.addPane(id, DEFAULT_W, index);
        this.focusPane(pane);
        this.save();
        this.layout();
        if (pane.hidden) toast("Pane opened but hidden: the window is too narrow (the main chat keeps " + this.minMain + " px)");
        return pane;
    }

    addPane(id, width, index) {
        const pane = {id, width: clampWidth(width), focusedAt: Date.now(), retry: 0, forceThrow: false, hidden: false, waiting: false, shownWidth: 0};
        pane.el = el("div", "cp-pane");
        pane.el.setAttribute("data-cp-id", id);
        const divider = el("div", "cp-divider");
        divider.setAttribute("role", "separator");
        divider.setAttribute("aria-orientation", "vertical");
        divider.title = "Drag to resize";
        const head = el("div", "cp-head");
        pane.kind = el("span", "cp-kind");
        pane.title = el("span", "cp-title");
        pane.guild = el("span", "cp-guild");
        head.append(pane.kind, pane.title, pane.guild, button("jump", "Open in main view", "jump"), button("close", "Close pane", "close"));
        pane.body = el("div", "cp-body");
        pane.el.append(divider, head, pane.body);
        if (index === undefined || index >= this.panes.length) {
            this.root.appendChild(pane.el);
            this.panes.push(pane);
        } else {
            this.root.insertBefore(pane.el, this.panes[index].el);
            this.panes.splice(index, 0, pane);
        }
        pane.root = BdApi.ReactDOM.createRoot(pane.body);
        this.renderPane(pane);
        this.ensureMessages(id);
        return pane;
    }

    renderPane(pane) {
        const channel = this.stores.ChannelStore.getChannel(pane.id) || pane.channel;
        if (!channel || !pane.root) return;
        pane.channel = channel;
        this.updateHead(pane);
        const React = BdApi.React, C = this.components();
        pane.waiting = !this.chat;
        const guild = channel.guild_id && this.stores.GuildStore ? this.stores.GuildStore.getGuild(channel.guild_id) || null : null;
        const tree = pane.waiting
            ? React.createElement(C.Note, {text: "Open any channel once to load panes"})
            : React.createElement(C.Boundary, {key: pane.retry, plugin: this, pane}, React.createElement(C.PaneChat, {plugin: this, pane, channel, guild}));
        try { pane.root.render(tree); } catch (error) { console.error("[ChannelPanes] render failed", error); }
    }

    // A pane with no or few messages in the store asks Discord for the latest 50, like opening the channel does.
    ensureMessages(id) {
        try {
            const messages = this.stores.MessageStore && this.stores.MessageStore.getMessages(id);
            if (messages && (messages.loadingMore || messages.length >= 25)) return;
            if (this.messageActions) this.messageActions.fetchMessages({channelId: id, limit: 50});
        } catch (error) { /* the chat shows what the store has */ }
    }

    updateHead(pane) {
        const info = describe(pane.channel, this.stores);
        pane.kind.textContent = "";
        pane.kind.appendChild(icon(info.icon));
        pane.title.textContent = info.title;
        pane.title.title = info.title;
        pane.guild.textContent = info.guild;
    }

    focusPane(pane) {
        pane.focusedAt = Date.now();
        this.setRing(pane.id);
        this.givePriority(pane);
    }

    // Discord sends "type anywhere", global paste and mention inserts to the chat whose dispatch group
    // was bumped last (it bumps on mousedown/focus in a chat, and a freshly mounted chat lands last).
    // The ring and that priority are kept together: the ringed pane, or else the main chat.
    givePriority(pane) {
        clearTimeout(this.priorityTimer);
        let tries = 0, settled = false;
        const chatIn = host => host.querySelector('main[class*="chatContent"]');
        const attempt = () => {
            this.priorityTimer = 0;
            if (!this.root || (pane && !this.panes.includes(pane))) return;
            // wait until every pane's chat is mounted (a later mount would land last again), then one more beat for its effects
            const mounted = this.panes.every(p => p.waiting || p.error || p.body.querySelector(".cp-fail") || chatIn(p.body));
            const chat = pane ? chatIn(pane.body) : this.mainChat();
            const group = mounted && chat && chatGroup(chat);
            if (group && settled) { try { group.bumpDispatchPriority(); } catch (error) { /* Discord changed; typing keeps Discord's own order */ } return; }
            if (group) settled = true;
            if (++tries < 40) this.priorityTimer = setTimeout(attempt, group ? 150 : 100);
        };
        attempt();
    }

    setRing(id) {
        if (this.focusedId === id) return;
        this.focusedId = id;
        for (const pane of this.panes) pane.el.classList.toggle("cp-focused", pane.id === id);
    }

    close(id) {
        const pane = this.byId(String(id));
        if (!pane) return;
        const ringed = this.focusedId === pane.id;
        this.removePane(pane);
        if (ringed) this.givePriority(null);
        this.save();
        this.scheduleLayout();
    }

    closeAll() {
        for (const pane of this.panes.slice()) this.removePane(pane);
        this.save();
        this.layout();
    }

    removePane(pane) {
        this.syncPane(pane); // what was typed since the last sync (draft saves are debounced)
        this.unmount(pane);
        this.panes.splice(this.panes.indexOf(pane), 1);
        if (this.focusedId === pane.id) this.focusedId = null;
    }

    unmount(pane) {
        try { if (pane.root) pane.root.unmount(); } catch (error) { console.error("[ChannelPanes] unmount failed", error); }
        pane.root = null;
        if (pane.el) pane.el.remove();
    }

    retryPane(id) {
        const pane = this.byId(id);
        if (!pane) return;
        pane.forceThrow = false;
        pane.error = null;
        pane.retry++;
        this.renderPane(pane);
        this.givePriority(this.focusedId ? this.byId(this.focusedId) : null);
    }

    // Renamed channels re-render their pane; a channel missing from the store keeps its last view.
    channelsChanged() {
        if (this.pending.length) this.resolvePending();
        for (const pane of this.panes) {
            const channel = this.stores.ChannelStore.getChannel(pane.id);
            if (channel && channel !== pane.channel) this.renderPane(pane);
        }
    }

    jump(id) {
        const channel = this.stores.ChannelStore.getChannel(id);
        const go = this.navFn();
        if (!channel || !go) return false;
        try { go("/channels/" + (channel.guild_id || "@me") + "/" + channel.id); return true; } catch (error) { return false; }
    }

    // Discord's router transition, looked up on first use. Missing → the jump button does nothing.
    navFn() {
        if (this.nav) return this.nav; // not found yet: look again next time (webpack may not have loaded it)
        this.nav = null;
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
        return this.nav;
    }

    // ---- hide / show Discord's left sidebar -------------------------------------
    // A button in the title bar and Cmd+\\ (Ctrl+\\ elsewhere) toggle data-cv-nosidebar on <html>; the CSS
    // hides the channel list (the server list stays). Independent of the panes, so it works even if they are disabled.
    startSidebarToggle() {
        BdApi.DOM.addStyle("ChannelPanes-sidebar", SIDEBAR_CSS);
        const ui = BdApi.Data.load("ChannelPanes", "ui") || {};
        this.sidebarHidden = !!ui.sidebarHidden;
        this.sidebarButton = el("button", "cp-sidebar-toggle");
        this.sidebarButton.type = "button";
        this.sidebarButton.innerHTML = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2"/><path d="M6 2.8v10.4"/></svg>';
        this.sidebarButton.addEventListener("click", () => this.toggleSidebar());
        document.body.appendChild(this.sidebarButton);
        this.onSidebarKey = event => {
            const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
            if (mod && !event.shiftKey && !event.altKey && event.code === "Backslash" && !promptPadOpen()) {
                event.preventDefault();
                event.stopPropagation();
                this.toggleSidebar();
            }
        };
        window.addEventListener("keydown", this.onSidebarKey, true);
        this.applySidebar();
    }

    stopSidebarToggle() {
        window.removeEventListener("keydown", this.onSidebarKey, true);
        if (this.sidebarButton) this.sidebarButton.remove();
        this.sidebarButton = null;
        document.documentElement.removeAttribute("data-cv-nosidebar");
        BdApi.DOM.removeStyle("ChannelPanes-sidebar-w");
        BdApi.DOM.removeStyle("ChannelPanes-sidebar");
    }

    applySidebar() {
        // Remember how wide Discord's server list column is (read while the sidebar is still shown), so hiding keeps exactly that.
        if (this.sidebarHidden && !document.documentElement.hasAttribute("data-cv-nosidebar")) {
            const base = document.querySelector('div[class*="base_"]');
            const first = base ? parseFloat(getComputedStyle(base).gridTemplateColumns.replace(/\[[^\]]*\]/g, " ").trim()) : NaN;
            // via a style element: Discord rewrites the style attribute of <html>
            if (first >= 40 && first <= 140) { BdApi.DOM.removeStyle("ChannelPanes-sidebar-w"); BdApi.DOM.addStyle("ChannelPanes-sidebar-w", ":root { --cp-guilds-w: " + first + "px; }"); }
        }
        document.documentElement.toggleAttribute("data-cv-nosidebar", this.sidebarHidden);
        if (!this.sidebarHidden) BdApi.DOM.removeStyle("ChannelPanes-sidebar-w");
        if (this.sidebarButton) {
            const keys = IS_MAC ? "Cmd+\\" : "Ctrl+\\";
            this.sidebarButton.title = (this.sidebarHidden ? "Show channel list" : "Hide channel list") + " (" + keys + ")";
            this.sidebarButton.setAttribute("aria-label", this.sidebarButton.title);
            this.sidebarButton.setAttribute("aria-pressed", String(this.sidebarHidden));
        }
        if (this.root && typeof this.scheduleLayout === "function") { this.scheduleLayout(); setTimeout(() => { if (this.root) this.scheduleLayout(); }, 120); }
    }

    toggleSidebar() {
        this.sidebarHidden = !this.sidebarHidden;
        BdApi.Data.save("ChannelPanes", "ui", {sidebarHidden: this.sidebarHidden});
        this.applySidebar();
    }

    // ---- persistence --------------------------------------------------------
    save() {
        const panes = this.panes.map(pane => ({id: pane.id, width: pane.width})).concat(this.pending);
        BdApi.Data.save("ChannelPanes", "state", {panes});
    }

    restore() {
        const saved = BdApi.Data.load("ChannelPanes", "state");
        const list = saved && Array.isArray(saved.panes) ? saved.panes.filter(item => item && /^\d+$/.test(String(item.id))).slice(0, MAX_PANES) : [];
        this.pending = [];
        list.forEach((item, i) => {
            const channel = this.stores.ChannelStore.getChannel(String(item.id));
            if (this.canOpen(channel)) this.addPane(String(item.id), item.width, this.panes.length).focusedAt = i;
            else if (!channel) this.pending.push({id: String(item.id), width: clampWidth(item.width)});
        });
        if (this.panes.length + this.pending.length !== list.length) this.save();
        if (this.panes.length) this.givePriority(null);
    }

    // Saved panes whose channel is not in Discord's store yet (slow start, offline, an archived thread) stay
    // pending, and stay saved, until the store has them: checked on every ChannelStore change and poll.
    // Dropped only when the channel turns out to have no chat, or the pane is already open / the slots are full.
    resolvePending() {
        const still = [];
        for (const item of this.pending) {
            const channel = this.stores.ChannelStore.getChannel(item.id);
            if (!channel) { still.push(item); continue; }
            if (this.canOpen(channel) && !this.byId(item.id) && this.panes.length < MAX_PANES) this.addPane(item.id, item.width, this.panes.length).focusedAt = 0;
        }
        const changed = still.length !== this.pending.length;
        this.pending = still;
        if (changed) { this.save(); this.scheduleLayout(); this.givePriority(this.focusedId ? this.byId(this.focusedId) : null); }
    }

    // ---- input ------------------------------------------------------------
    rootClick(event) {
        const btn = event.target.closest && event.target.closest("[data-act]");
        const pane = btn && this.paneOf(btn);
        if (!pane) return;
        const act = btn.getAttribute("data-act");
        if (act === "close") this.close(pane.id);
        else if (act === "jump") this.jump(pane.id);
    }

    rootMouseDown(event) {
        const divider = event.target.closest && event.target.closest(".cp-divider");
        const pane = divider && this.paneOf(divider);
        if (pane && event.button === 0) this.startResize(event, pane, divider);
    }

    startResize(event, pane, divider) {
        event.preventDefault();
        const startX = event.clientX, startW = pane.shownWidth || pane.width;
        const shield = el("div", "cp-shield");
        this.root.appendChild(shield);
        divider.classList.add("cp-drag");
        this.dragging = true;
        const move = ev => {
            pane.width = Math.round(Math.min(Math.max(startW + startX - ev.clientX, MIN_W), this.maxWidth(pane)));
            this.scheduleLayout();
        };
        const done = () => {
            this.dragging = false;
            shield.remove();
            divider.classList.remove("cp-drag");
            this.save();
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
            this.cleanupPointer = null;
        };
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", up);
        window.addEventListener("blur", up);
        this.cleanupPointer = cleanup;
    }

    // Focus ring follows the last click: inside a pane rings it, elsewhere clears it
    // (clicks in Discord's popouts and menus keep it, they are often opened from the pane).
    pointerCapture(event) {
        const target = event.target instanceof Element ? event.target : null;
        const pane = target && this.paneOf(target);
        if (pane) { this.focusPane(pane); return; }
        if (this.focusedId && !(target && target.closest('[class*="layerContainer"]'))) {
            this.setRing(null);
            this.givePriority(null);
        }
    }

    // Window capture phase, before Discord's handlers:
    //  - Cmd+Shift+W (Ctrl+Shift+W elsewhere) closes the pane focus is in, or the ringed pane;
    //  - a printable key aimed at a pane but not at an editable element goes to the pane's own
    //    message box, so Discord's "type anywhere" never sends it to the main channel's box;
    //  - Esc after clicking a pane does not reach Discord's global Esc (which acts on the main channel).
    keyCapture(event) {
        if (!this.panes.length) return;
        const target = event.target instanceof Element ? event.target : null;
        const inRoot = !!(target && this.root && this.root.contains(target));
        const bodyTarget = !target || target === document.body || target === document.documentElement;
        const pane = inRoot ? this.paneOf(target) : (bodyTarget && this.focusedId ? this.byId(this.focusedId) : null);
        if (!pane) return;
        const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (mod && event.shiftKey && !event.altKey && event.code === "KeyW") {
            event.preventDefault();
            event.stopPropagation();
            this.close(pane.id);
            return;
        }
        if (isEditable(target)) {
            // Up arrow in a pane's message box that already has text: Discord would start editing your last
            // message instead of moving the caret. Hide the key from Discord (the browser still moves the
            // caret), unless an autocomplete list is open, which needs the arrows.
            if (inRoot && event.key === "ArrowUp" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
                const box = target.closest('[role="textbox"]');
                const hasText = !!box && box.textContent.replace(/[\uFEFF\u200B\s]/g, "").length > 0;
                if (hasText && !pane.body.querySelector('[class*="autocomplete"]')) event.stopPropagation();
            }
            return;
        }
        if (event.key === "Escape") { if (!inRoot) event.stopPropagation(); return; }
        if (event.key && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const box = pane.body.querySelector('[role="textbox"]');
            if (box) { box.focus(); event.stopPropagation(); }
        }
    }

    // Alt+click on a channel, thread or DM in the sidebar opens it in a pane instead of navigating.
    altClick(event) {
        if (!event.altKey || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || !this.root) return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target || this.root.contains(target)) return;
        const id = channelIdFrom(target);
        if (!id || !this.canOpen(this.stores.ChannelStore.getChannel(id))) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.type === "click") this.open(id);
    }

    // ---- context menus ------------------------------------------------------
    patchMenus() {
        const CM = BdApi.ContextMenu;
        if (!CM || typeof CM.patch !== "function") return;
        const add = (tree, channel, label) => {
            if (!this.canOpen(channel) || !tree || !tree.props) return;
            const item = CM.buildItem({type: "text", id: MENU_ITEM_ID, label: this.byId(channel.id) ? "Focus pane" : label, action: () => this.open(channel.id)});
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
            "channel-context": (tree, props) => add(tree, fromProps(props), "Open in pane"),
            "thread-context": (tree, props) => add(tree, fromProps(props), "Open in pane"),
            "gdm-context": (tree, props) => add(tree, fromProps(props), "Open in pane"),
            "user-context": (tree, props) => add(tree, dmFor(props), "Open DM in pane"),
        };
        for (const navId of Object.keys(this.menuHandlers)) {
            const handler = this.menuHandlers[navId];
            try {
                this.unpatches.push(CM.patch(navId, (tree, props) => {
                    try { handler(tree, props || {}); } catch (error) { console.error("[ChannelPanes] menu patch failed", error); }
                }));
            } catch (error) { console.error("[ChannelPanes] could not patch " + navId, error); }
        }
    }

    components() {
        if (this.comps) return this.comps;
        const React = BdApi.React, h = React.createElement;
        class Boundary extends React.Component {
            constructor(props) { super(props); this.state = {error: null}; }
            static getDerivedStateFromError(error) { return {error}; }
            componentDidCatch(error) {
                console.error("[ChannelPanes] pane failed to render", error);
                this.props.pane.error = String((error && error.message) || error).slice(0, 200);
            }
            render() {
                if (!this.state.error) return this.props.children;
                const {plugin, pane} = this.props;
                const later = fn => () => setTimeout(fn, 0); // never unmount a root from inside its own event
                return h("div", {className: "cp-fail", role: "alert"},
                    h("span", null, "This pane failed to render"), h("span", {className: "cp-sep"}, "·"),
                    h("button", {className: "cp-link", type: "button", onClick: later(() => plugin.retryPane(pane.id))}, "Retry"),
                    h("span", {className: "cp-sep"}, "·"),
                    h("button", {className: "cp-link", type: "button", onClick: later(() => plugin.close(pane.id))}, "Close"));
            }
        }
        const PaneChat = ({plugin, pane, channel, guild}) => {
            if (pane.forceThrow) throw new Error("ChannelPanes test: forced pane failure");
            return h(plugin.chat.type, {channel, guild, chatInputType: plugin.chat.inputType});
        };
        const Note = ({text}) => h("div", {className: "cp-note"}, text);
        this.comps = {Boundary, PaneChat, Note};
        return this.comps;
    }

    // ---- debug hook (DEBUG only) ---------------------------------------------
    // Every second reads $BD_PANES_DEBUG_DIR/cmd.json {id, steps: [[action, ...args], ...]}; a new id runs the named
    // built-in actions in order and writes the results to $BD_PANES_DEBUG_DIR/out.json. No eval.
    startDebug() {
        if (!DEBUG_DIR) return;
        const fs = require("fs");
        const read = () => { try { return JSON.parse(String(fs.readFileSync(DEBUG_DIR + "/cmd.json", "utf8"))); } catch (error) { return null; } };
        const first = read();
        this.lastCmd = first && first.id; // a command left over from before this start is not re-run
        this.debugBusy = false;
        this.debugTimer = setInterval(() => {
            if (this.debugBusy) return;
            const cmd = read();
            if (!cmd || !cmd.id || cmd.id === this.lastCmd) return;
            this.lastCmd = cmd.id;
            this.debugBusy = true;
            this.runSteps(cmd.steps || []).then(results => {
                this.debugBusy = false;
                const text = JSON.stringify({id: cmd.id, at: new Date().toISOString(), results}, null, 1);
                try { fs.writeFileSync(DEBUG_DIR + "/out.tmp", text); fs.renameSync(DEBUG_DIR + "/out.tmp", DEBUG_DIR + "/out.json"); } catch (error) { /* dir gone */ }
            });
        }, 1000);
    }

    async runSteps(steps) {
        const actions = this.debugActions(), results = [];
        for (const step of steps) {
            const [name, ...args] = Array.isArray(step) ? step : [step];
            if (!Object.prototype.hasOwnProperty.call(actions, name)) { results.push({step: name, error: "unknown action"}); continue; }
            try { results.push({step: name, result: await actions[name](...args)}); }
            catch (error) { results.push({step: name, error: String((error && error.stack) || error).slice(0, 600)}); }
        }
        return results;
    }

    debugActions() {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const pane = i => { const p = this.panes[Number(i)]; if (!p) throw new Error("no pane " + i); return p; };
        return {
            wait: ms => sleep(Math.min(Number(ms) || 0, 15000)).then(() => "waited"),
            state: () => this.debugState(),
            probe: () => this.probe(),
            measure: () => this.measure(),
            memory: () => this.memory(),
            saved: () => BdApi.Data.load("ChannelPanes", "state"),
            open: id => { const p = this.open(String(id)); return p ? this.panes.indexOf(p) : null; },
            close: i => { this.close(pane(i).id); return this.panes.length; },
            closeAll: () => { this.closeAll(); return this.panes.length; },
            focus: i => { this.focusPane(pane(i)); return this.focusedId; },
            width: (i, w) => { const p = pane(i); p.width = Math.round(Math.min(Math.max(Number(w), MIN_W), this.maxWidth(p))); this.save(); this.layout(); return p.width; },
            drag: (i, dx) => this.debugDrag(pane(i), Number(dx)),
            throwPane: i => { const p = pane(i); p.forceThrow = true; p.retry++; this.renderPane(p); return "forced"; },
            retry: i => { this.retryPane(pane(i).id); return "retried"; },
            failState: i => { const p = pane(i); const box = p.body.querySelector(".cp-fail"); return {fail: !!box, text: box && box.textContent, buttons: box ? box.querySelectorAll("button").length : 0, messages: p.body.querySelectorAll('[id^="chat-messages-"]').length, error: p.error || null}; },
            minMain: px => { this.minMain = Math.max(100, Number(px) || MIN_MAIN); this.layout(); return this.minMain; },
            snippet: needle => this.debugSnippet(String(needle)),
            priority: () => this.debugPriority(),
            overflow: i => this.debugOverflow(pane(i)),
            chain: i => this.debugChain(pane(i)),
            cssTry: key => { const rules = {
                    a: '.cp-body [id^="message-accessories-"] { min-width: 0 !important; max-width: 100% !important; overflow: hidden; }',
                    b: '.cp-body [id^="message-accessories-"] { min-width: 0 !important; max-width: 100% !important; overflow: hidden; } .cp-body [id^="message-accessories-"] > * { max-width: 100% !important; min-width: 0 !important; }',
                    c: '.cp-body li[id^="chat-messages-"] > div { min-width: 0 !important; max-width: 100% !important; } .cp-body [id^="message-accessories-"] { min-width: 0 !important; max-width: 100% !important; overflow: hidden; } .cp-body [id^="message-accessories-"] > * { max-width: 100% !important; min-width: 0 !important; }',
                }; if (key && rules[key]) BdApi.DOM.addStyle("ChannelPanes-try", rules[key]); else BdApi.DOM.removeStyle("ChannelPanes-try"); return key || "off"; },
            fit: cases => cases.map(c => ({input: c, out: fitPanes(c.widths, c.avail, MIN_MAIN, MIN_W)})),
            typeInPane: (i, text, mode) => this.debugType(pane(i), String(text), mode),
            clearPane: (i, text) => this.debugClear(pane(i), String(text)),
            keyTest: i => this.debugKeys(pane(i)),
            altClick: id => this.debugAltClick(String(id)),
            ctxTest: id => this.debugMenus(String(id)),
            stopCheck: () => this.debugStopCheck(),
            jump: i => { const before = this.stores.SelectedChannelStore.getChannelId(); const ok = this.jump(pane(i).id); return sleep(1200).then(() => ({ok, before, after: this.stores.SelectedChannelStore.getChannelId()})); },
            navigate: id => { const ok = this.jump(String(id)); return sleep(1200).then(() => ({ok, now: this.stores.SelectedChannelStore.getChannelId()})); },
        };
    }

    debugState() {
        const MS = this.stores.MessageStore;
        return {
            disabled: !!this.disabled, chatCached: !!this.chat, shrinkMode: this.shrinkMode, minMain: this.minMain, tokens: this.tokens, marginPx: this.marginPx, avail: this.avail, focusedId: this.focusedId,
            rootOn: !!(this.root && this.root.classList.contains("cp-on")), pending: this.pending, debugTimer: !!this.debugTimer,
            selected: this.stores.SelectedChannelStore && this.stores.SelectedChannelStore.getChannelId(),
            panes: this.panes.map((p, i) => ({
                i, id: p.id, type: p.channel && p.channel.type, title: p.title.textContent, guild: p.guild.textContent, width: p.width, shownWidth: p.shownWidth,
                hidden: p.hidden, waiting: p.waiting, error: p.error || null, focused: p.id === this.focusedId,
                storeMessages: MS ? MS.getMessages(p.id).length : null, renderedMessages: p.body.querySelectorAll('[id^="chat-messages-"]').length,
                textbox: !!p.body.querySelector('[role="textbox"]'), draftLen: (() => { try { const d = this.stores.DraftStore.getDraft(p.id, 0); return d ? d.length : 0; } catch (error) { return null; } })(), placeholder: (p.body.querySelector('[role="textbox"]') || {}).getAttribute ? p.body.querySelector('[role="textbox"]').getAttribute("aria-label") : null,
                nodes: p.body.getElementsByTagName("*").length,
            })),
        };
    }

    measure() {
        const rect = node => { if (!node) return null; const r = node.getBoundingClientRect(); return {x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right), b: Math.round(r.bottom)}; };
        const main = this.mainChat(), layout = this.findLayout();
        const mainBox = main && main.querySelector('[role="textbox"]');
        const rootR = this.root && this.root.classList.contains("cp-on") ? rect(this.root) : null;
        const mainR = rect(main);
        const hitIn = (node, x, y) => { const hit = document.elementFromPoint(x, y); return !!(hit && node && node.contains(hit)); };
        const boxR = rect(mainBox);
        const members = document.querySelector('[class*="membersWrap"], aside[class*="membersWrap"], [class*="members_"]');
        return {
            window: {w: window.innerWidth, h: window.innerHeight}, main: mainR, root: rootR,
            page: layout && rect(layout.page), content: layout && rect(layout.content), members: rect(members && (!this.root || !this.root.contains(members)) ? members : null),
            mainBox: boxR, mainBoxVisible: boxR ? hitIn(mainBox.closest('[class*="channelTextArea"]') || mainBox, boxR.x + boxR.w / 2, boxR.y + boxR.h / 2) : null,
            overlap: !!(mainR && rootR && mainR.r > rootR.x + 0.5),
            panes: this.panes.map(p => ({id: p.id, rect: p.hidden ? null : rect(p.el), hidden: p.hidden, centerHitsPane: p.hidden ? null : (() => { const r = p.el.getBoundingClientRect(); return hitIn(p.el, r.left + r.width / 2, r.top + r.height / 2); })()})),
            pageMarginRight: layout && getComputedStyle(layout.page).marginRight, contentPaddingRight: layout && getComputedStyle(layout.content).paddingRight, pageInlineStyle: layout && layout.page.getAttribute("style"), contentInlineStyle: layout && layout.content.getAttribute("style"),
        };
    }

    memory() {
        const mem = performance.memory || {};
        return {usedHeapMB: mem.usedJSHeapSize ? Math.round(mem.usedJSHeapSize / 1048576) : null, documentNodes: document.getElementsByTagName("*").length,
            paneNodes: this.panes.map(p => p.body.getElementsByTagName("*").length)};
    }

    probe() {
        const out = {};
        const brief = node => node ? (node.tagName + "." + String(node.className && node.className.baseVal !== undefined ? node.className.baseVal : node.className).slice(0, 70)) : null;
        const chain = [];
        for (let node = this.mainChat(); node && node !== document.documentElement; node = node.parentElement) {
            const s = getComputedStyle(node);
            if (s.zIndex !== "auto" || s.transform !== "none" || s.isolation === "isolate" || s.opacity !== "1" || s.filter !== "none" || (s.contain && s.contain !== "none") || s.willChange !== "auto" || s.position === "fixed" || node.id) {
                chain.push({el: brief(node), id: node.id, z: s.zIndex, pos: s.position, transform: s.transform !== "none", iso: s.isolation, opacity: s.opacity, filter: s.filter !== "none", contain: s.contain, willChange: s.willChange});
            }
        }
        out.stackChain = chain;
        const mount = document.getElementById("app-mount");
        const kid = node => { const s = getComputedStyle(node); return {el: brief(node), z: s.zIndex, pos: s.position, kids: node.children.length}; };
        out.appMountKids = mount ? Array.from(mount.children).map(kid) : null;
        out.bodyKids = Array.from(document.body.children).map(kid);
        out.layerContainers = Array.from(document.querySelectorAll('[class*="layerContainer"]')).map(node => Object.assign(kid(node), {parent: brief(node.parentElement)}));
        const layers = document.querySelector('[class*="layers_"]');
        out.layers = layers ? Array.from(layers.children).map(node => ({el: brief(node), ariaHidden: node.getAttribute("aria-hidden"), vis: getComputedStyle(node).visibility, z: getComputedStyle(node).zIndex})) : null;
        out.htmlClass = document.documentElement.className.slice(0, 300);
        out.bodyClass = document.body.className.slice(0, 200);
        const test = document.createElement("div");
        document.body.appendChild(test);
        const ts = getComputedStyle(test);
        out.varsInBody = {textNormal: ts.getPropertyValue("--text-normal"), mainColor: ts.getPropertyValue("--main-color"), font: ts.getPropertyValue("--font-primary").slice(0, 60), bgPrimary: ts.getPropertyValue("--background-primary"), color: ts.color, fontFamily: ts.fontFamily.slice(0, 60)};
        test.remove();
        const main = this.mainChat();
        if (main) { const ms = getComputedStyle(main); out.varsInMain = {textNormal: ms.getPropertyValue("--text-normal"), mainColor: ms.getPropertyValue("--main-color"), color: ms.color}; }
        out.themeAncestors = [];
        for (let node = main; node; node = node.parentElement) if (/theme-|visual-refresh/.test(String(node.className))) out.themeAncestors.push(brief(node));
        const found = main && findChatFiber(main);
        out.chat = found ? {depth: found.depth, keys: Object.keys(found.props), inputType: Object.keys(found.props.chatInputType || {}).slice(0, 12), analytics: found.props.chatInputType && found.props.chatInputType.analyticsName} : null;
        const DS = this.stores.DraftStore;
        out.draftStore = DS ? Object.getOwnPropertyNames(Object.getPrototypeOf(DS)).slice(0, 30) : null;
        try { const m = BdApi.Webpack.getByKeys("transitionTo"); out.transitionTo = m ? {type: typeof m.transitionTo, keys: Object.keys(m).slice(0, 12)} : null; } catch (error) { out.transitionTo = String(error); }
        out.navFound = !!this.navFn();
        const F = BdApi.Webpack.Filters;
        out.hasBySource = !!(F && F.bySource);
        if (F && F.bySource) {
            out.navIds = {};
            for (const id of ["channel-context", "thread-context", "user-context", "gdm-context", "channel-list-text-context"]) {
                try { out.navIds[id] = !!BdApi.Webpack.getModule(F.bySource('"' + id + '"'), {first: true}); } catch (error) { out.navIds[id] = String(error).slice(0, 80); }
            }
            out.keyStrings = {};
            for (const s of ['"mod+shift+w"', '"meta+shift+w"', '"ctrl+shift+w"', "shift+w"]) {
                try { out.keyStrings[s] = !!BdApi.Webpack.getModule(F.bySource(s), {first: true}); } catch (error) { out.keyStrings[s] = String(error).slice(0, 80); }
            }
        }
        const items = Array.from(document.querySelectorAll('[data-list-item-id^="channels___"]'));
        out.sidebarItems = items.length;
        out.sidebarSample = items.slice(0, 2).map(node => ({el: brief(node), href: node.getAttribute("href"), id: node.getAttribute("data-list-item-id")}));
        const CS = this.stores.ChannelStore, cur = this.stores.SelectedChannelStore.getChannelId(), curCh = CS.getChannel(cur);
        out.selected = cur && {id: cur, type: curCh && curCh.type, guild: curCh && curCh.guild_id};
        const ids = items.map(node => node.getAttribute("data-list-item-id").slice(11));
        out.sidebarChannels = ids.map(id => CS.getChannel(id)).filter(Boolean).slice(0, 60).map(c => ({id: c.id, name: c.name, type: c.type, parent: c.parent_id}));
        out.docFocus = document.hasFocus();
        out.dpr = window.devicePixelRatio;
        const layout = this.findLayout();
        if (layout) {
            const s = getComputedStyle(layout.page), cs = getComputedStyle(layout.content);
            out.layoutCss = {pageWidth: s.width, pageJustify: s.justifySelf, pageGridCol: s.gridColumn, pageGridArea: s.gridArea, pageBox: s.boxSizing, pageMaxW: s.maxWidth,
                contentCols: cs.gridTemplateColumns, contentAreas: cs.gridTemplateAreas, contentPad: cs.padding, contentBox: cs.boxSizing, contentWidth: cs.width, contentPos: cs.position, shrinkMode: this.shrinkMode};
            out.layout = {tokens: this.tokens, pageFlex: s.flex, pageMinWidth: s.minWidth, pageMargin: s.margin, pagePos: s.position, contentDisplay: cs.display, contentDir: cs.flexDirection, pageKids: Array.from(layout.page.children).map(brief), contentKids: Array.from(layout.content.children).map(brief)};
        }
        return out;
    }

    // Outermost elements inside a pane that stick out past its right edge, with the sizes that force them wider.
    debugOverflow(pane) {
        const right = pane.body.getBoundingClientRect().right + 1, out = [];
        const walk = (node, depth) => {
            for (const child of node.children) {
                const r = child.getBoundingClientRect();
                if (r.right > right && r.width > 0) {
                    const s = getComputedStyle(child);
                    out.push({depth, el: child.tagName + "." + String(child.className && child.className.baseVal !== undefined ? child.className.baseVal : child.className).slice(0, 60), w: Math.round(r.width), right: Math.round(r.right), minW: s.minWidth, width: s.width, flex: s.flex, display: s.display, gridCols: s.gridTemplateColumns.slice(0, 60)});
                    if (out.length >= 14) return;
                } else if (depth < 14 && out.length < 14) walk(child, depth + 1);
            }
        };
        walk(pane.body, 0);
        return {paneRight: Math.round(right), bodyW: pane.body.clientWidth, scrollW: pane.body.scrollWidth, found: out};
    }

    // Ancestors of the first message text that sticks out of the pane, with their sizing.
    debugChain(pane) {
        const right = pane.body.getBoundingClientRect().right + 1;
        const text = Array.from(pane.body.querySelectorAll('[id^="message-content-"]')).find(n => n.getBoundingClientRect().right > right);
        if (!text) return {none: true};
        const out = [];
        for (let node = text; node && node !== pane.body && out.length < 16; node = node.parentElement) {
            const s = getComputedStyle(node), r = node.getBoundingClientRect();
            out.push({el: node.tagName + "." + String(node.className).slice(0, 50), id: node.id ? node.id.replace(/\d+/g, "#") : "", w: Math.round(r.width), minW: s.minWidth, width: s.width.slice(0, 12), display: s.display, cols: s.gridTemplateColumns.slice(0, 50), ovx: s.overflowX});
        }
        return out;
    }

    // Which chat's box currently receives Discord's "type anywhere" (the last TEXTAREA_FOCUS subscriber).
    debugPriority() {
        const CD = BdApi.Webpack.getModule(m => m && m.emitter && typeof m.dispatchToLastSubscribed === "function" && typeof m.resubscribe === "function", {searchExports: true});
        if (!CD || !CD.emitter) return {error: "no ComponentDispatch"};
        const all = CD.emitter.listeners("TEXTAREA_FOCUS"), last = all[all.length - 1];
        const owns = chat => { const g = chat && chatGroup(chat); return !!(g && g.emitter && g.emitter.listeners("TEXTAREA_FOCUS").includes(last)); };
        let who = owns(this.mainChat()) ? "main" : "other";
        this.panes.forEach((p, i) => { if (owns(p.body.querySelector('main[class*="chatContent"]'))) who = "pane " + i; });
        return {listeners: all.length, last: who, ring: this.focusedId, mainGroup: !!chatGroup(this.mainChat() || document.body)};
    }

    // Short excerpts of Discord's module source around a fixed string (to check whether a key combo is taken).
    debugSnippet(needle) {
        const W = BdApi.Webpack, F = W.Filters, out = [];
        const mods = W.modules || null;
        if (!mods) return {error: "no BdApi.Webpack.modules"};
        for (const id of Object.keys(mods)) {
            let src;
            try { src = String(mods[id]); } catch (error) { continue; }
            let at = src.indexOf(needle);
            while (at >= 0 && out.length < 12) { out.push({id, text: src.slice(Math.max(0, at - 90), at + needle.length + 60)}); at = src.indexOf(needle, at + 1); }
            if (out.length >= 12) break;
        }
        return out;
    }

    async debugDrag(pane, dx) {
        // Drives the real divider handlers with synthetic mouse events (dx < 0 widens the pane).
        const divider = pane.el.querySelector(".cp-divider"), r = divider.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const opts = (cx) => ({bubbles: true, cancelable: true, button: 0, clientX: cx, clientY: y});
        divider.dispatchEvent(new MouseEvent("mousedown", opts(x)));
        for (let k = 1; k <= 5; k++) { document.dispatchEvent(new MouseEvent("mousemove", opts(x + (dx * k) / 5))); await new Promise(resolve => setTimeout(resolve, 40)); }
        document.dispatchEvent(new MouseEvent("mouseup", opts(x + dx)));
        await new Promise(resolve => setTimeout(resolve, 250));
        return {width: pane.width, shownWidth: pane.shownWidth, saved: BdApi.Data.load("ChannelPanes", "state")};
    }

    async debugType(pane, text, mode) {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const DS = this.stores.DraftStore, mainId = this.stores.SelectedChannelStore.getChannelId();
        const box = pane.body.querySelector('[role="textbox"]');
        if (!box) throw new Error("pane has no textbox");
        const main = this.mainChat(), mainBox = main && main.querySelector('[role="textbox"]');
        const info = value => ({len: value ? value.length : 0, hasMarker: !!value && value.includes(text)});
        const snapshot = () => ({paneDraft: info(DS.getDraft(pane.id, 0)), mainDraft: info(DS.getDraft(mainId, 0)), paneBox: info(box.textContent), mainBox: info(mainBox && mainBox.textContent)});
        const before = snapshot();
        let used;
        if (mode === "real" && !document.hasFocus()) {
            const prev = document.activeElement;
            box.focus();
            await sleep(120);
            used = document.execCommand("insertText", false, text) ? "execCommand" : "execCommand-failed";
            await sleep(80);
            if (prev && prev !== document.body && prev.focus) prev.focus(); else box.blur();
        } else {
            const editor = slateEditor(box);
            if (!editor) throw new Error("no editor");
            const line = editor.children.length - 1, leaves = editor.children[line].children, li = leaves.length - 1;
            editor.apply({type: "insert_text", path: [line, li], offset: String(leaves[li].text || "").length, text});
            used = mode === "real" ? "editor (window has focus, skipped focus path)" : "editor";
        }
        await sleep(1200);
        return {used, mainId, paneId: pane.id, before, after: snapshot(), activeInMain: !!(main && main.contains(document.activeElement))};
    }

    async debugClear(pane, text) {
        const box = pane.body.querySelector('[role="textbox"]'), editor = box && slateEditor(box);
        if (!editor) throw new Error("no editor");
        let removed = 0;
        editor.children.forEach((line, li) => (line.children || []).forEach((leaf, ti) => {
            const at = typeof leaf.text === "string" ? leaf.text.indexOf(text) : -1;
            if (at >= 0) { editor.apply({type: "remove_text", path: [li, ti], offset: at, text}); removed++; }
        }));
        await new Promise(resolve => setTimeout(resolve, 1200));
        const d = this.stores.DraftStore.getDraft(pane.id, 0);
        return {removed, paneDraftHasMarker: !!d && d.includes(text), paneDraftLen: d ? d.length : 0};
    }

    async debugKeys(pane) {
        if (document.hasFocus()) return {skipped: "Discord window has focus, not moving focus while the user may be typing"};
        const prev = document.activeElement, main = this.mainChat();
        const where = () => { const a = document.activeElement; return pane.body.contains(a) ? "pane" : main && main.contains(a) ? "main" : a === document.body ? "body" : brief2(a); };
        const out = {};
        this.setRing(pane.id);
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        document.body.dispatchEvent(new KeyboardEvent("keydown", {key: "x", code: "KeyX", bubbles: true, cancelable: true}));
        out.bodyTargetGoesTo = where();
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        const scroller = pane.body.querySelector('[class*="scroller"]') || pane.body;
        scroller.dispatchEvent(new KeyboardEvent("keydown", {key: "y", code: "KeyY", bubbles: true, cancelable: true}));
        out.paneTargetGoesTo = where();
        let reached = false;
        const spy = () => { reached = true; };
        document.addEventListener("keydown", spy);
        scroller.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", code: "Escape", bubbles: true, cancelable: true}));
        document.removeEventListener("keydown", spy);
        out.escapeReachedDocument = reached;
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        if (prev && prev !== document.body && prev.focus) prev.focus();
        out.restoredFocus = where();
        return out;
    }

    async debugAltClick(id) {
        const link = document.querySelector('[data-list-item-id="channels___' + id + '"]');
        if (!link) return {skipped: "channel not in sidebar"};
        const before = this.stores.SelectedChannelStore.getChannelId();
        let leaked = false;
        const guard = event => { leaked = true; event.preventDefault(); event.stopPropagation(); }; // safety net if our handler missed
        link.addEventListener("click", guard);
        link.addEventListener("mousedown", guard);
        const opts = {bubbles: true, cancelable: true, altKey: true, button: 0};
        link.dispatchEvent(new MouseEvent("mousedown", opts));
        link.dispatchEvent(new MouseEvent("click", opts));
        link.removeEventListener("click", guard);
        link.removeEventListener("mousedown", guard);
        await new Promise(resolve => setTimeout(resolve, 600));
        return {opened: !!this.byId(id), leaked, selectedBefore: before, selectedAfter: this.stores.SelectedChannelStore.getChannelId(), resolved: channelIdFrom(link)};
    }

    debugMenus(id) {
        const channel = this.stores.ChannelStore.getChannel(id);
        const out = {registered: this.unpatches.length, navIds: Object.keys(this.menuHandlers)};
        for (const navId of Object.keys(this.menuHandlers)) {
            const tree = {props: {children: [BdApi.React.createElement("div", {key: "x"})]}};
            const props = navId === "user-context" ? {user: {id: (channel && channel.recipients && channel.recipients[0]) || "0"}, channel} : {channel};
            this.menuHandlers[navId](tree, props);
            const last = tree.props.children[tree.props.children.length - 1];
            out[navId] = {added: tree.props.children.length === 2, itemLabel: last && last.props && last.props.children && last.props.children.props ? last.props.children.props.label : null};
        }
        return out;
    }

    debugStopCheck() {
        const layout = this.findLayout();
        const page = layout && layout.page;
        const inlineBefore = page && page.getAttribute("style");
        const panesBefore = this.panes.length;
        this.stop();
        const left = {
            panesBefore,
            cpElements: document.querySelectorAll('[class^="cp-"], [class*=" cp-"]').length,
            cpStyles: document.querySelectorAll('[id^="ChannelPanes"], [id*="ChannelPanes"]').length,
            pageInlineBefore: inlineBefore, pageInlineAfter: page && page.getAttribute("style"),
            pageRightAfter: page && Math.round(page.getBoundingClientRect().right), contentPaddingAfter: page && getComputedStyle(page.parentElement).paddingRight, contentInlineAfter: page && page.parentElement.getAttribute("style"),
            timers: {poll: !!this.pollTimer, debug: !!this.debugTimer, raf: !!this.layoutRaf}, unpatches: this.unpatches.length, channelListener: this.channelListener, root: !!this.root,
        };
        this.start();
        left.restartedPanes = this.panes.length;
        return left;
    }
};

// ---- pure helpers -----------------------------------------------------------

// Which panes fit: widths are oldest → newest; the oldest hide first until the main chat keeps minMain.
// If even the newest alone does not fit, it is shown narrower (down to minPane) when that fits.
function fitPanes(widths, avail, minMain, minPane) {
    const shown = widths.map(() => true), out = widths.slice();
    let total = widths.reduce((a, b) => a + b, 0);
    for (let i = 0; i < widths.length && avail - total < minMain; i++) { shown[i] = false; total -= widths[i]; }
    const last = widths.length - 1;
    if (last >= 0 && !shown[last] && avail - minMain >= minPane) {
        shown[last] = true;
        out[last] = Math.min(widths[last], Math.floor(avail - minMain));
    }
    return {shown, widths: out};
}

function findChatFiber(main) {
    const key = Object.keys(main).find(k => k.startsWith("__reactFiber"));
    let fiber = key && main[key];
    for (let depth = 0; fiber && depth < 40; depth++, fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (typeof fiber.type === "function" && props && typeof props === "object") {
            const keys = Object.keys(props).sort().join(",");
            if (keys === "channel,chatInputType,guild" && props.channel && props.chatInputType) return {type: fiber.type, props, depth};
        }
    }
    return null;
}

// The dispatch group of a chat (Discord's ComponentDispatch priority lives on it), from its main element.
function chatGroup(main) {
    const key = Object.keys(main).find(k => k.startsWith("__reactFiber"));
    let fiber = key && main[key];
    for (let depth = 0; fiber && depth < 25; depth++, fiber = fiber.return) {
        const ref = fiber.stateNode && fiber.stateNode.dispatchGroupRef;
        if (ref && ref.current && typeof ref.current.bumpDispatchPriority === "function") return ref.current;
    }
    return null;
}

// PromptPad's writing overlay covers the whole window while open: keys and drops are its own then.
function promptPadOpen() { return !!document.querySelector(".pp-overlay.pp-open"); }

function slateEditor(box) {
    const key = Object.keys(box).find(k => k.startsWith("__reactFiber"));
    let fiber = key && box[key];
    for (let depth = 0; fiber && depth < 40; depth++, fiber = fiber.return) {
        const editor = fiber.memoizedProps && fiber.memoizedProps.editor;
        if (editor && typeof editor.apply === "function" && Array.isArray(editor.children)) return editor;
    }
    return null;
}

// Channel id from a sidebar channel / thread / DM element: data-list-item-id "channels___<id>" or its /channels/ link.
function channelIdFrom(node) {
    const item = node.closest('[data-list-item-id^="channels___"]');
    const match = item && /^channels___(\d+)$/.exec(item.getAttribute("data-list-item-id"));
    if (match) return match[1];
    if (!node.closest('nav, [class*="sidebar_"], [class*="privateChannels"]')) return null;
    const link = node.closest('a[href^="/channels/"]');
    const parts = link ? link.getAttribute("href").split("/") : [];
    return parts[3] && /^\d+$/.test(parts[3]) ? parts[3] : null;
}

function describe(channel, stores) {
    const guild = channel.guild_id && stores.GuildStore ? stores.GuildStore.getGuild(channel.guild_id) : null;
    const guildName = guild ? guild.name : "";
    if (channel.type === 1 || channel.type === 3) {
        const users = (channel.recipients || []).map(id => stores.UserStore && stores.UserStore.getUser(id)).filter(Boolean);
        const names = users.map(user => user.globalName || user.global_name || user.username);
        return {icon: "at", title: channel.name || names.join(", ") || "Direct message", guild: channel.type === 3 ? "Group DM" : "Direct message"};
    }
    if (THREAD_TYPES.has(channel.type)) {
        const parent = channel.parent_id && stores.ChannelStore.getChannel(channel.parent_id);
        return {icon: "thread", title: (parent ? parent.name + " › " : "") + channel.name, guild: guildName};
    }
    return {icon: "hash", title: channel.name, guild: guildName};
}

function clampWidth(width) { const w = Math.round(Number(width)); return Number.isFinite(w) && w >= MIN_W ? w : (Number.isFinite(w) && w > 0 ? MIN_W : DEFAULT_W); }

function token(node, prefix) {
    if (!node || !node.classList) return null;
    for (const name of node.classList) if (name.startsWith(prefix)) return name;
    return null;
}

// Plain text of a Discord message box: one line per editor line, emoji as their :name: / character.
function draftText(box) {
    const lines = box.querySelectorAll('[data-slate-node="element"]');
    const read = node => {
        let text = "";
        for (const child of node.childNodes) {
            if (child.nodeType === 3) text += child.nodeValue;
            else if (child.nodeType !== 1) continue;
            else if (child.tagName === "IMG") text += child.getAttribute("alt") || "";
            else if (child.tagName === "BR") continue;
            else text += read(child);
        }
        return text;
    };
    const parts = lines.length ? Array.from(lines).filter(line => !line.parentElement.closest('[data-slate-node="element"]')).map(read) : [read(box)];
    return parts.join("\n").replace(/[\uFEFF\u200B]/g, "").replace(/\s+$/, "");
}

function isEditable(node) { return !!node && (node.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)); }

function setStyle(node, prop, value) { if (node.style[prop] !== value) node.style[prop] = value; }

function toast(text) { try { BdApi.UI.showToast(text, {type: "info"}); } catch (error) { /* no toast API */ } }

function brief2(node) { return node ? node.tagName + "." + String(node.className).slice(0, 40) : null; }

// ---- DOM helpers ----------------------------------------------------------------

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
}

function button(act, label, iconName) {
    const node = el("button", "cp-btn cp-" + act);
    node.type = "button";
    node.setAttribute("data-act", act);
    node.setAttribute("aria-label", label);
    node.title = label;
    node.appendChild(icon(iconName));
    return node;
}

const ICONS = {
    close: [["path", {d: "M3.8 3.8l6.4 6.4"}], ["path", {d: "M10.2 3.8l-6.4 6.4"}]],
    jump: [["path", {d: "M6 2.8H3.2a.9.9 0 0 0-.9.9v7.1c0 .5.4.9.9.9h7.1c.5 0 .9-.4.9-.9V8"}], ["path", {d: "M8.4 2.3h3.3v3.3"}], ["path", {d: "M11.6 2.4 6.6 7.4"}]],
    hash: [["path", {d: "M5.6 2.2 4.4 11.8"}], ["path", {d: "M9.6 2.2 8.4 11.8"}], ["path", {d: "M2.6 5.2h9.2"}], ["path", {d: "M2.2 8.8h9.2"}]],
    thread: [["path", {d: "M2.4 3.2h9.2v6H7l-2.6 2.2V9.2h-2Z"}]],
    at: [["circle", {cx: 7, cy: 7, r: 2.1}], ["path", {d: "M9.1 7v.9a1.7 1.7 0 0 0 3.4 0V7a5.5 5.5 0 1 0-2.2 4.4"}]],
};

function icon(name) {
    const svg = svgEl("svg", {class: "cp-icon cp-icon-" + name, viewBox: "0 0 14 14", "aria-hidden": "true", focusable: "false"});
    for (const [tag, attrs] of ICONS[name]) svg.appendChild(svgEl(tag, attrs));
    return svg;
}

function svgEl(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const name in attrs || {}) node.setAttribute(name, String(attrs[name]));
    return node;
}

const SIDEBAR_CSS = `
/* Hidden = only the channel list (and the user area under it) goes; the server list stays. Discord lays the window out as a
   grid: [server list] [channel list] [page]. Collapse the middle column and hide what sat in it. */
html[data-cv-nosidebar] div[class*="base_"] { grid-template-columns: [start] var(--cp-guilds-w, 66px) [guildsEnd] 0px [channelsEnd] minmax(0, 1fr) [end] !important; }
html[data-cv-nosidebar] div[class*="base_"] > div[class*="content_"] > div[class*="sidebar_"] { width: var(--cp-guilds-w, 66px) !important; min-width: 0 !important; }
html[data-cv-nosidebar] div[class*="base_"] > div[class*="content_"] > div[class*="sidebar_"] > :is([class*="sidebarList_"], [class*="sidebarResizeHandle_"], [class*="panels_"]) { display: none !important; }
.cp-sidebar-toggle { position: fixed; top: 5px; left: 146px; z-index: 2147482000; width: 26px; height: 22px; padding: 0; border: 0; border-radius: 6px;
  display: flex; align-items: center; justify-content: center; background: transparent; color: var(--interactive-normal, #b5bac1); cursor: pointer; -webkit-app-region: no-drag; }
.cp-sidebar-toggle:hover { background: rgba(255, 255, 255, 0.1); color: var(--interactive-hover, #fff); }
.cp-sidebar-toggle[aria-pressed="true"] { color: var(--main-color, #2a9d8f); }
.cp-sidebar-toggle:focus-visible { outline: 2px solid var(--main-color, #2a9d8f); outline-offset: 1px; }
/* with the sidebar hidden the Controls / Health / Usage circles move up into the title bar; each panel sizes its own circle there */
`;

const CSS = `
html[data-cp-drop] [class*="uploadArea_"] { opacity: 0 !important; pointer-events: none !important; }
.cp-pane.cp-drop::before { content: "Drop to attach here"; position: absolute; inset: 6px; z-index: 7; pointer-events: none; display: flex; align-items: center; justify-content: center;
  border: 2px dashed var(--main-color, #2a9d8f); border-radius: 10px; background: rgba(12, 16, 20, 0.55); color: #fff; font-size: 15px; font-weight: 600; }
.cp-root { position: fixed; display: none; flex-direction: row; box-sizing: border-box; pointer-events: auto;
  font-family: var(--font-primary, "gg sans", "Noto Sans", sans-serif); color: var(--text-normal, #dbdee1); }
.cp-root.cp-on { display: flex; }
.cp-root *, .cp-root *::before, .cp-root *::after { box-sizing: border-box; }
.cp-pane { position: relative; flex: none; height: 100%; min-width: 0; display: flex; flex-direction: column;
  background: rgba(12, 16, 20, 0.92); border-left: 1px solid rgba(255, 255, 255, 0.08); contain: layout paint; }
.cp-pane.cp-hidden { display: none; }
.cp-pane.cp-focused::after { content: ""; position: absolute; inset: 0; z-index: 5; pointer-events: none;
  box-shadow: inset 0 0 0 1px var(--main-color, #2a9d8f); opacity: 0.55; }

.cp-divider { position: absolute; top: 0; bottom: 0; left: 0; width: 6px; z-index: 6; cursor: col-resize; }
.cp-divider::before { content: ""; position: absolute; top: 0; bottom: 0; left: 0; width: 2px; background: transparent; }
.cp-divider:hover::before, .cp-divider.cp-drag::before { background: var(--main-color, #2a9d8f); }
.cp-shield { position: fixed; inset: 0; z-index: 10; cursor: col-resize; }

.cp-head { flex: none; height: 36px; display: flex; align-items: center; gap: 6px; padding: 0 6px 0 12px; user-select: none;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08); background: rgba(255, 255, 255, 0.025); }
.cp-kind { flex: none; display: inline-flex; color: var(--channel-icon, #80848e); }
.cp-title { flex: 0 1 auto; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  font-size: 14px; font-weight: 600; line-height: 20px; color: var(--header-primary, #f2f3f5); }
.cp-guild { flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  font-size: 12px; line-height: 20px; color: var(--text-muted, #949ba4); opacity: 0.8; }
.cp-btn { flex: none; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center;
  background: transparent; color: var(--interactive-normal, #b5bac1); cursor: pointer; transition: background-color 120ms ease, color 120ms ease; }
.cp-btn:hover { background: rgba(255, 255, 255, 0.08); color: var(--interactive-hover, #fff); }
.cp-btn:active { background: rgba(255, 255, 255, 0.13); }
.cp-btn:focus { outline: none; }
.cp-btn:focus-visible { outline: 2px solid var(--main-color, #2a9d8f); outline-offset: -2px; }
.cp-icon { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }

.cp-body { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.cp-note { margin: auto; padding: 16px; max-width: 260px; text-align: center; font-size: 13px; line-height: 18px; color: var(--text-muted, #949ba4); }
.cp-fail { margin: 12px; padding: 8px 10px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; line-height: 18px;
  color: var(--text-normal, #dbdee1); border-radius: 8px; border: 1px solid rgba(242, 86, 92, 0.3); border-left: 3px solid #f2565c; background: rgba(242, 86, 92, 0.08); }
.cp-sep { color: var(--text-muted, #949ba4); }
.cp-link { padding: 0; border: 0; background: none; font: inherit; color: var(--main-color, #2a9d8f); cursor: pointer; }
.cp-link:hover { text-decoration: underline; }
@media (prefers-reduced-motion: reduce) { .cp-root * { transition: none !important; } }
`;
