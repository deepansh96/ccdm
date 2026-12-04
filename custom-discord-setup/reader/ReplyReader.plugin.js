/**
 * @name ReplyReader
 * @author CCDM
 * @version 1.1.1
 * @description Main-chat reply reader for CCDM conversations: shows a wrapping question/options bar above the message box (0 px when idle; inserts the letter without sending), optional folding of long older agent messages from text estimates with "Show all (N lines)", and optional spacing tightening for consecutive agent split parts within 15 s. Makes no network requests and reads no files.
 */

const POLL_MS = 5000;              // single safety timer; does nothing while document.hidden
const RECOMPUTE_THROTTLE_MS = 250; // coalesce MessageStore bursts
const JOIN_WINDOW_MS = 15000;      // consecutive same-author agent messages within 15 s join as one block
const FOLD_MIN_GAP_MS = 120000;    // message must be posted >= 2 min before owner's next message to fold
const MAX_STYLED_MESSAGES = 60;    // only generate fold/join CSS rules for the newest 60 messages
const MAX_OPT_GAP_LINES = 12;      // keep option group open across up to 12 description lines
const LAST_Q_WINDOW_LINES = 6;     // accept mid-line "?" sentences within the last 6 non-empty lines
const LINE_HEIGHT_PX = 22;         // standard Discord message line-height for fold max-height
const CHAR_WIDTH_PX = 7.8;         // average character width for wrapped-line estimation
const NOTE_MS = 2800;              // short note duration when clicking an option while box has text
const FLASH_MS = 1400;             // highlight duration after clicking "Show message"
const DYNAMIC_STYLE_ID = "rr-dynamic";

const AGENT_NAME_RE = /^.+-(claude|codex|gemini)( · \d+%)?$/i;
const EMOJI_TO_LETTER = {"🇦": "A", "🇧": "B", "🇨": "C", "🇩": "D", "🇪": "E", "🇫": "F"};
const LETTER_KEYS = ["A", "B", "C", "D", "E", "F"];
const NUMBER_KEYS = ["1", "2", "3", "4"];

const EMOJI_OPT_RE = /^\s*(?:[-*•]\s+)?(🇦|🇧|🇨|🇩|🇪|🇫)\s*(?:\*\*)?(?:[).:\]–—-]\s*)?(?:\*\*)?(.+?)\s*$/;
const LETTER_OPT_RE = /^\s*(?:[-*•]\s+)?(?:\*\*)?([A-F])(?:\*\*)?([).:\]])(?:\*\*)?\s+(.+?)\s*$/;
const NUMBER_OPT_RE = /^\s*(?:[-*•]\s+)?(?:\*\*)?([1-4])(?:\*\*)?([).:\]])(?:\*\*)?\s+(.+?)\s*$/;
const LETTER_CONT_RE = /^\s*(?:[-*•]\s+)?(?:\*\*)?[G-Z](?:\*\*)?[).:\]](?:\*\*)?\s+/;
const NUMBER_CONT_RE = /^\s*(?:[-*•]\s+)?(?:\*\*)?(?:[5-9]|[1-9]\d+)(?:\*\*)?[).:\]](?:\*\*)?\s+/;
const HEADING_RE = /^\s*#{1,6}\s+/;

const DEFAULT_SETTINGS = {
    showQuestionBar: true,
    foldEnabled: false,
    foldOnlyBeforeOwnerReply: true,
    foldThresholdLines: 30,
    foldShowLines: 12,
    joinSplitParts: false,
};

class ReplyReader {
    constructor() {
        this.running = false;
        this.stores = {};
        this.listeners = [];
        this.agentStateRef = null;
        this.agentStateUnsub = null;
        this.nav = null;
        this.timer = 0;
        this.throttleTimer = 0;
        this.throttleAt = 0;
        this.noteTimer = 0;
        this.flashTimer = 0;
        this.pinRaf = 0;
        this.timers = new Set();

        this.scroller = null;
        this.qbarSlot = null;
        this.qbar = null;
        this.qbarNote = null;
        this.dynamicStyleEl = null;

        this.settings = loadSettings();
        this.expandedGroups = new Set();     // "cid:headId" expanded for this session
        this.foldDecisions = new Map();      // "cid:headId" -> {editedKey, skipVisible: boolean}
        this.dismissedTurns = new Map();     // cid -> turnKey dismissed for this session
        this.foldedCutToGroup = new Map();   // "cid:cutMid" -> "cid:headId" for delegated click expand
        this.activeQuestion = null;          // current detected question/options payload

        this.lastChannelId = null;
        this.lastMessagesCol = null;
        this.lastMessagesLen = -1;
        this.lastMsgSig = null;
        this.lastDynamicCss = null;
        this.lastQbarKey = null;

        // Counters for cost verification in headless harness
        this.recomputeCount = 0;
        this.styleWrites = 0;
        this.qbarWrites = 0;

        this.onSelected = () => this.selectedChanged();
        this.onMessages = () => this.messagesChanged();
        this.onVisible = () => this.visibilityChanged();
        this.onScrollerClick = event => this.scrollerClick(event);
    }

    start() {
        if (this.running) this.stop();
        this.running = true;
        this.settings = loadSettings();
        this.findModules();
        BdApi.DOM.addStyle("ReplyReader", CSS);

        this.listen("SelectedChannelStore", this.onSelected);
        this.listen("MessageStore", this.onMessages);
        this.subscribeAgentState();
        document.addEventListener("visibilitychange", this.onVisible);

        if (!document.hidden) this.recomputeNow();
        this.timer = setInterval(() => this.tick(), POLL_MS);
    }

    stop() {
        this.running = false;
        clearInterval(this.timer);
        clearTimeout(this.throttleTimer);
        clearTimeout(this.noteTimer);
        clearTimeout(this.flashTimer);
        if (this.pinRaf) cancelAnimationFrame(this.pinRaf);
        this.timer = this.throttleTimer = this.noteTimer = this.flashTimer = this.pinRaf = 0;
        for (const t of this.timers) clearTimeout(t);
        this.timers.clear();

        document.removeEventListener("visibilitychange", this.onVisible);
        for (const [store, fn] of this.listeners) {
            try { store.removeChangeListener(fn); } catch (error) { /* store gone */ }
        }
        this.listeners = [];
        this.nav = null;
        if (this.agentStateUnsub) {
            try { this.agentStateUnsub(); } catch (error) { /* ignore */ }
            this.agentStateUnsub = null;
        }
        this.agentStateRef = null;
        this.unbindScroller();
        this.removeQuestionBar();
        if (this.dynamicStyleEl) { this.dynamicStyleEl.remove(); this.dynamicStyleEl = null; }
        const orphan = document.getElementById(DYNAMIC_STYLE_ID);
        if (orphan) orphan.remove();
        for (const flashed of document.querySelectorAll(".rr-jump-flash")) flashed.classList.remove("rr-jump-flash");

        this.expandedGroups.clear();
        this.foldDecisions.clear();
        this.dismissedTurns.clear();
        this.foldedCutToGroup.clear();
        this.activeQuestion = null;
        this.lastChannelId = null;
        this.lastMessagesCol = null;
        this.lastMessagesLen = -1;
        this.lastMsgSig = null;
        this.lastDynamicCss = null;
        this.lastQbarKey = null;
        BdApi.DOM.removeStyle("ReplyReader");
    }

    // ---- BetterDiscord settings panel ------------------------------------------------------
    getSettingsPanel() {
        const panel = el("div", "rr-settings");

        const mkSwitch = (key, title, desc) => {
            const row = el("label", "rr-set-row");
            const info = el("div", "rr-set-info");
            info.append(el("div", "rr-set-title", title), el("div", "rr-set-desc", desc));
            const input = document.createElement("input");
            input.type = "checkbox";
            input.className = "rr-set-chk";
            input.setAttribute("data-rr-set", key);
            input.checked = !!this.settings[key];
            input.addEventListener("change", () => {
                this.settings[key] = !!input.checked;
                this.saveSettings();
                this.syncSettingStates(panel);
                if (this.running && !document.hidden) this.recomputeNow();
            });
            row.append(info, input);
            return row;
        };

        const mkNumber = (key, title, desc, min, max) => {
            const row = el("label", "rr-set-row rr-set-num-row");
            const info = el("div", "rr-set-info");
            info.append(el("div", "rr-set-title", title), el("div", "rr-set-desc", desc));
            const input = document.createElement("input");
            input.type = "number";
            input.className = "rr-set-num";
            input.min = String(min);
            input.max = String(max);
            input.setAttribute("data-rr-set", key);
            input.value = String(this.settings[key]);
            input.addEventListener("change", () => {
                const n = clamp(Math.round(Number(input.value) || DEFAULT_SETTINGS[key]), min, max);
                input.value = String(n);
                this.settings[key] = n;
                this.saveSettings();
                if (this.running && !document.hidden) this.recomputeNow();
            });
            row.append(info, input);
            return row;
        };

        panel.append(
            mkSwitch(
                "showQuestionBar",
                "Question bar above the message box",
                "Shows detected agent questions and options (0 px when idle). Clicking an option inserts the letter into an empty box and never sends."
            ),
            mkSwitch(
                "foldEnabled",
                "Fold long agent messages",
                "Folds long agent replies with a fade and a \"Show all\" button. The newest agent reply is never folded."
            ),
            mkSwitch(
                "foldOnlyBeforeOwnerReply",
                "Only fold messages from before my last reply (recommended)",
                "Only folds replies posted at least 2 minutes before your next message, and never folds what is already on screen."
            ),
            mkNumber(
                "foldThresholdLines",
                "Fold agent messages longer than (lines)",
                "Agent replies estimated longer than this many lines are folded (default 30).",
                15, 120
            ),
            mkNumber(
                "foldShowLines",
                "Lines to keep visible when folded",
                "How many lines stay visible above the fade before clicking \"Show all\" (default 12).",
                4, 25
            ),
            mkSwitch(
                "joinSplitParts",
                "Join split agent replies",
                "Tightens vertical spacing between consecutive agent messages by the same author within 15 seconds."
            )
        );
        this.syncSettingStates(panel);
        return panel;
    }

    syncSettingStates(panel) {
        if (!panel) return;
        const foldOn = !!this.settings.foldEnabled;
        for (const key of ["foldOnlyBeforeOwnerReply", "foldThresholdLines", "foldShowLines"]) {
            const inp = panel.querySelector('[data-rr-set="' + key + '"]');
            if (inp) {
                inp.disabled = !foldOn;
                const row = inp.closest(".rr-set-row");
                if (row) row.classList.toggle("rr-set-dis", !foldOn);
            }
        }
    }

    saveSettings() {
        try { BdApi.Data.save("ReplyReader", "settings", this.settings); } catch (error) { /* ignore */ }
    }

    // ---- Discord stores & subscriptions ----------------------------------------------------
    findModules() {
        const W = BdApi.Webpack;
        const store = name => { try { return W.getStore(name) || null; } catch (error) { return null; } };
        this.stores = {
            MessageStore: store("MessageStore"),
            SelectedChannelStore: store("SelectedChannelStore"),
            UserStore: store("UserStore"),
            ChannelStore: store("ChannelStore"),
        };
    }

    listen(name, fn) {
        const store = this.stores[name];
        if (!store || typeof store.addChangeListener !== "function") return;
        try { store.addChangeListener(fn); this.listeners.push([store, fn]); } catch (error) { /* ignore */ }
    }

    // W6: re-subscribe cleanly whenever window.__ccdmAgentState is replaced (e.g. after AgentsPanel restarts).
    subscribeAgentState() {
        const api = typeof window !== "undefined" ? window.__ccdmAgentState : null;
        if (api === this.agentStateRef && (this.agentStateUnsub || !api)) return;
        if (this.agentStateUnsub) {
            try { this.agentStateUnsub(); } catch (error) { /* ignore */ }
            this.agentStateUnsub = null;
        }
        this.agentStateRef = null;
        if (api && typeof api.subscribe === "function") {
            try {
                this.agentStateUnsub = api.subscribe(() => {
                    if (this.running && !document.hidden) this.scheduleRecompute(false);
                });
                this.agentStateRef = api;
            } catch (error) { /* ignore */ }
        }
    }

    later(fn, ms) {
        const t = setTimeout(() => { this.timers.delete(t); if (this.running) fn(); }, ms);
        this.timers.add(t);
        return t;
    }

    currentChannelId() {
        const S = this.stores.SelectedChannelStore;
        if (!S || typeof S.getChannelId !== "function") return null;
        try {
            const id = S.getChannelId();
            return id ? String(id) : null;
        } catch (error) { return null; }
    }

    currentUserId() {
        const U = this.stores.UserStore;
        if (!U || typeof U.getCurrentUser !== "function") return null;
        try {
            const user = U.getCurrentUser();
            return user && user.id ? String(user.id) : null;
        } catch (error) { return null; }
    }

    navFn() {
        if (this.nav) return this.nav;
        try {
            const mod = BdApi.Webpack.getByKeys("transitionTo", "replaceWith");
            if (mod && typeof mod.transitionTo === "function") this.nav = path => mod.transitionTo(path);
        } catch (error) { /* try next */ }
        if (!this.nav) {
            try {
                const mod = BdApi.Webpack.getByKeys("transitionTo");
                if (mod && typeof mod.transitionTo === "function") this.nav = path => mod.transitionTo(path);
            } catch (error) { /* try bare export */ }
        }
        if (!this.nav) {
            try {
                const fn = BdApi.Webpack.getModule(m => typeof m === "function" && String(m).includes("Transitioning to"), {searchExports: true});
                if (fn) this.nav = path => fn(path);
            } catch (error) { /* try getByStrings */ }
        }
        if (!this.nav && typeof BdApi.Webpack.getByStrings === "function") {
            try {
                const fn = BdApi.Webpack.getByStrings("Transitioning to", {searchExports: true});
                if (typeof fn === "function") this.nav = path => fn(path);
            } catch (error) { /* stays null */ }
        }
        return this.nav || null;
    }

    // ---- event handlers & 250 ms throttle --------------------------------------------------
    visibilityChanged() {
        if (!this.running || document.hidden) return;
        this.recomputeNow();
    }

    tick() {
        if (!this.running || document.hidden) return;
        this.subscribeAgentState();
        const main = findMainChat();
        this.bindScroller(main);
        const cid = this.currentChannelId();
        const form = main ? mainChatForm(main) : null;
        const slotDetached = this.qbarSlot && (!form || this.qbarSlot.parentNode !== form.form);
        if (cid !== this.lastChannelId || slotDetached) {
            this.recomputeNow();
            return;
        }
        if (this.qbarSlot && form) this.mountQuestionSlot(form, false);
    }

    selectedChanged() {
        if (!this.running || document.hidden) return;
        this.lastMessagesCol = null;
        this.lastMessagesLen = -1;
        this.lastMsgSig = null;
        this.scheduleRecompute(true);
        for (const ms of [80, 260]) {
            this.later(() => {
                if (!document.hidden) this.recomputeNow();
            }, ms);
        }
    }

    messagesChanged() {
        if (!this.running || document.hidden) return;
        const cid = this.currentChannelId();
        if (!cid) return;
        const col = getMessagesCollection(this.stores.MessageStore, cid);
        const msgs = extractMessagesArray(col);
        // Fast O(1) skip when MessageStore returns the exact same immutable collection object as last time
        if (cid === this.lastChannelId && col && col === this.lastMessagesCol && msgs.length === this.lastMessagesLen) return;
        const ownerId = this.currentUserId();
        const sig = channelMessagesSig(cid, col, msgs, ownerId);
        if (cid === this.lastChannelId && sig === this.lastMsgSig) return;
        this.scheduleRecompute(false);
    }

    scheduleRecompute(immediate) {
        if (!this.running || document.hidden) return;
        const now = performance.now();
        const elapsed = now - this.throttleAt;
        if (immediate || (elapsed >= RECOMPUTE_THROTTLE_MS && !this.throttleTimer)) {
            if (this.throttleTimer) { clearTimeout(this.throttleTimer); this.throttleTimer = 0; }
            this.recomputeNow();
            return;
        }
        if (this.throttleTimer) return;
        const wait = Math.max(0, RECOMPUTE_THROTTLE_MS - elapsed);
        this.throttleTimer = setTimeout(() => {
            this.throttleTimer = 0;
            if (this.running && !document.hidden) this.recomputeNow();
        }, wait);
    }

    // ---- single delegated click listener on the chat scroller (zero scroll listener!) ------
    bindScroller(main) {
        const scroller = findMainChatScroller(main);
        if (scroller === this.scroller) return;
        this.unbindScroller();
        if (!scroller) return;
        this.scroller = scroller;
        scroller.addEventListener("click", this.onScrollerClick);
    }

    unbindScroller() {
        if (!this.scroller) return;
        this.scroller.removeEventListener("click", this.onScrollerClick);
        this.scroller = null;
    }

    scrollerClick(event) {
        if (!this.running || document.hidden || !this.foldedCutToGroup.size) return;
        const target = event.target;
        if (!target || typeof target.closest !== "function") return;
        if (target.closest("a, button, [role='button'], input, textarea")) return;
        const sel = window.getSelection && window.getSelection();
        if (sel && String(sel).trim().length > 0) return;

        const msgEl = target.closest('[id^="chat-messages-"]');
        if (!msgEl || msgEl.closest(".cp-root")) return;
        const cid = this.currentChannelId();
        const prefix = cid ? "chat-messages-" + cid + "-" : "";
        if (!prefix || !msgEl.id || !msgEl.id.startsWith(prefix)) return;
        const mid = msgEl.id.slice(prefix.length);
        const cutKey = cid + ":" + mid;
        const groupKey = this.foldedCutToGroup.get(cutKey);
        if (!groupKey) return;

        // Expand when clicking the "Show all (N lines)" ::after pill (event.target === msgEl near bottom)
        // or the faded bottom edge of #message-content-<mid>
        let hitExpand = false;
        if (target === msgEl) {
            const r = msgEl.getBoundingClientRect();
            if (r.height > 0 && event.clientY >= r.bottom - 42) hitExpand = true;
        } else {
            const content = target.closest('#message-content-' + mid) || target.closest('[class*="messageContent_"]');
            if (content && msgEl.contains(content)) {
                const cr = content.getBoundingClientRect();
                if (cr.height > 0 && event.clientY >= cr.bottom - 44) hitExpand = true;
            }
        }
        if (!hitExpand) return;

        event.preventDefault();
        event.stopPropagation();
        this.expandGroup(groupKey);
    }

    expandGroup(groupKey) {
        if (this.expandedGroups.has(groupKey)) return;
        this.expandedGroups.add(groupKey);
        this.recomputeNow();
    }

    // ---- main recomputation (selected channel only; single DOM lookup; zero height measuring) ----
    recomputeNow() {
        if (!this.running || document.hidden) return;
        this.throttleAt = performance.now();
        this.recomputeCount++;

        const main = findMainChat();
        this.bindScroller(main);
        const cid = this.currentChannelId();
        const ownerId = this.currentUserId();
        const col = cid ? getMessagesCollection(this.stores.MessageStore, cid) : null;
        const messages = extractMessagesArray(col);

        this.lastChannelId = cid;
        this.lastMessagesCol = col;
        this.lastMessagesLen = messages.length;
        this.lastMsgSig = cid ? channelMessagesSig(cid, col, messages, ownerId) : null;

        if (!cid || !SAFE_ID_RE.test(cid) || !messages.length || !isCcdmChannel(cid, messages)) {
            this.foldedCutToGroup.clear();
            this.activeQuestion = null;
            this.applyDynamicStyle("");
            this.removeQuestionBar();
            return;
        }

        const hasMoreAfter = Boolean(col && col.hasMoreAfter);
        const jumpTargetId = col && col.jumpTargetId ? String(col.jumpTargetId) : null;

        // 1. Locate owner's last typed message, last agent message owner reacted to (ANY reaction),
        //    and newest agent message.
        let lastOwnerMsgIdx = -1;
        let lastOwnerReactedAgentIdx = -1;
        let newestAgentIdx = -1;
        const ownerMsgIndices = [];

        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i];
            if (!msg) continue;
            if (isOwnerMessage(msg, ownerId)) {
                lastOwnerMsgIdx = i;
                ownerMsgIndices.push(i);
            } else if (isAgentMessage(msg, ownerId)) {
                newestAgentIdx = i;
                if (ownerReactedAny(msg)) lastOwnerReactedAgentIdx = i;
            }
        }

        // 2. Question & options detection:
        //    - Finding 2d: when the store holds an older history window (hasMoreAfter), hide the bar.
        //    - Finding 1: start scan after the LATER of owner's last typed message and last agent message he reacted to.
        let detected = null;
        if (this.settings.showQuestionBar && !hasMoreAfter) {
            const scanStartIdx = Math.max(lastOwnerMsgIdx, lastOwnerReactedAgentIdx) + 1;
            const span = [];
            for (let i = scanStartIdx; i < messages.length; i++) {
                if (isAgentMessage(messages[i], ownerId)) span.push(messages[i]);
            }
            detected = detectQuestionAndOptions(span);
            if (detected && this.dismissedTurns.get(cid) === detected.turnKey) {
                detected = null;
            }
        }
        this.activeQuestion = detected;
        this.renderQuestionBar(cid, detected, main);

        // 3. Restrict fold/join CSS rules to the newest 60 messages (Finding 7)
        const styleStartIdx = Math.max(0, messages.length - MAX_STYLED_MESSAGES);

        // 4. Build split-part join groups (consecutive same-author agent messages within 15 s)
        //    Grouping first lets Finding 13 fold a split reply as ONE unit with no fade in the middle.
        const agentGroups = []; // [{items: [{idx, id, msg}], isJoined: bool[]}]
        const joins = [];
        let curGroup = null;

        for (let i = styleStartIdx; i < messages.length; i++) {
            const msg = messages[i];
            if (!msg || !msg.id || !SAFE_ID_RE.test(String(msg.id)) || !isAgentMessage(msg, ownerId)) {
                curGroup = null;
                continue;
            }
            const mid = String(msg.id);
            const prev = i > 0 ? messages[i - 1] : null;
            const canJoin = Boolean(
                this.settings.joinSplitParts &&
                curGroup &&
                prev &&
                prev === curGroup.items[curGroup.items.length - 1].msg &&
                sameAgentAuthor(prev, msg) &&
                withinJoinWindow(prev, msg)
            );
            if (canJoin) {
                joins.push({cid, prevId: String(prev.id), id: mid});
                curGroup.items.push({idx: i, id: mid, msg});
            } else {
                curGroup = {items: [{idx: i, id: mid, msg}]};
                agentGroups.push(curGroup);
            }
        }

        // 5. Text-based folding (Findings 2a, 2b, 2c, 7, 13):
        //    - Estimate rendered lines from text + chat width (zero DOM height measuring)
        //    - Never fold the newest agent reply group
        //    - Never fold the jump target (col.jumpTargetId)
        //    - Require >= 2 min between group's last message and owner's next message
        //    - Never fold a group that is already in the viewport at the moment the fold decision first applies
        const folds = [];
        const hiddenContinuations = [];
        const nextFoldedCut = new Map();
        const threshold = clamp(Math.round(Number(this.settings.foldThresholdLines) || DEFAULT_SETTINGS.foldThresholdLines), 15, 120);
        const showLines = clamp(Math.round(Number(this.settings.foldShowLines) || DEFAULT_SETTINGS.foldShowLines), 4, 25);

        if (this.settings.foldEnabled && agentGroups.length) {
            const chatWidthPx = estimateChatTextWidth(this.scroller, main);
            let scrollerRect = null; // read lazily at most once per recompute

            for (const group of agentGroups) {
                const head = group.items[0];
                const tail = group.items[group.items.length - 1];
                const groupKey = cid + ":" + head.id;

                // Newest agent message (or newest joined reply) is NEVER folded
                if (newestAgentIdx >= head.idx && newestAgentIdx <= tail.idx) continue;

                // Finding 2c: never fold the jump target
                if (jumpTargetId && group.items.some(it => it.id === jumpTargetId)) continue;

                // Setting (default ON): only fold messages from before owner's last typed message
                if (this.settings.foldOnlyBeforeOwnerReply && tail.idx >= lastOwnerMsgIdx) continue;

                // Finding 2a: must be posted at least 2 minutes before owner's next message
                const nextOwnerIdx = findNextOwnerIdx(ownerMsgIndices, tail.idx);
                if (nextOwnerIdx >= 0) {
                    const gapMs = toMs(messages[nextOwnerIdx].timestamp) - toMs(tail.msg.timestamp);
                    if (!isFinite(gapMs) || gapMs < FOLD_MIN_GAP_MS) continue;
                }

                // Expanded by user for this session
                if (this.expandedGroups.has(groupKey)) continue;

                // Estimate rendered line count from text + chat width (no DOM height reads!)
                const partLines = group.items.map(it => estimateRenderedLines(it.msg.content || "", chatWidthPx));
                const totalLines = partLines.reduce((a, b) => a + b, 0);
                if (totalLines <= threshold) continue;

                // Finding 2a: never fold a message that is in the viewport at the moment the decision first applies
                const groupEdited = group.items.map(it => editedKey(it.msg)).join(",");
                let dec = this.foldDecisions.get(groupKey);
                if (!dec || dec.editedKey !== groupEdited) {
                    let onScreen = false;
                    if (main && this.scroller) {
                        if (!scrollerRect) scrollerRect = this.scroller.getBoundingClientRect();
                        if (scrollerRect.height > 0) {
                            for (const it of group.items) {
                                const node = main.querySelector("#chat-messages-" + cid + "-" + it.id);
                                if (!node) continue;
                                const nr = node.getBoundingClientRect();
                                if (nr.height > 0 && nr.bottom > scrollerRect.top + 4 && nr.top < scrollerRect.bottom - 4) {
                                    onScreen = true;
                                    break;
                                }
                            }
                        }
                    }
                    dec = {editedKey: groupEdited, skipVisible: onScreen};
                    this.foldDecisions.set(groupKey, dec);
                }
                if (dec.skipVisible) continue;

                // Finding 13: fold the joined group as ONE unit (no fade in the middle)
                let acc = 0;
                let cutIdx = 0;
                let remainingLines = showLines;
                for (let k = 0; k < group.items.length; k++) {
                    if (acc + partLines[k] >= showLines) {
                        cutIdx = k;
                        remainingLines = Math.max(2, showLines - acc);
                        break;
                    }
                    acc += partLines[k];
                    cutIdx = k;
                    remainingLines = Math.max(2, showLines - acc);
                }

                const cutItem = group.items[cutIdx];
                const foldPx = Math.max(44, Math.round(remainingLines * LINE_HEIGHT_PX));
                folds.push({cid, id: cutItem.id, lines: totalLines, foldPx});
                nextFoldedCut.set(cid + ":" + cutItem.id, groupKey);

                // Hide any continuation parts after the cut part so there is one clean fade and one "Show all" pill
                for (let k = cutIdx + 1; k < group.items.length; k++) {
                    hiddenContinuations.push({cid, id: group.items[k].id});
                }
            }
        }
        this.foldedCutToGroup = nextFoldedCut;

        // 6. Generate ONE <style id="rr-dynamic"> with cheap ID-based selectors
        const css = buildDynamicCss(folds, joins, hiddenContinuations);
        this.applyDynamicStyle(css);
    }

    applyDynamicStyle(css) {
        if (css === this.lastDynamicCss && (!css || (this.dynamicStyleEl && this.dynamicStyleEl.isConnected))) return;
        this.lastDynamicCss = css;
        if (!css) {
            if (this.dynamicStyleEl && this.dynamicStyleEl.textContent !== "") {
                this.dynamicStyleEl.textContent = "";
                this.styleWrites++;
            }
            return;
        }
        if (!this.dynamicStyleEl || !this.dynamicStyleEl.isConnected) {
            let node = document.getElementById(DYNAMIC_STYLE_ID);
            if (!node) {
                node = document.createElement("style");
                node.id = DYNAMIC_STYLE_ID;
                document.head.appendChild(node);
            }
            this.dynamicStyleEl = node;
        }
        if (this.dynamicStyleEl.textContent !== css) {
            this.dynamicStyleEl.textContent = css;
            this.styleWrites++;
        }
    }

    // ---- Question bar UI (0 px when idle, 2-line wrapping layout, pins scroller to bottom) ----
    removeQuestionBar() {
        if (this.qbarSlot) { this.qbarSlot.remove(); this.qbarSlot = null; }
        this.qbar = null;
        this.qbarNote = null;
        this.lastQbarKey = null;
    }

    mountQuestionSlot(found, pinBottom) {
        if (!this.qbarSlot || !found || !found.form) return;
        const cmdBar = found.form.querySelector(".ap-cmdbar");
        const beforeNode = (cmdBar && cmdBar.parentNode === found.form) ? cmdBar : found.anchor;
        if (this.qbarSlot.parentNode === found.form && this.qbarSlot.nextSibling === beforeNode) return;
        const scroller = this.scroller || findMainChatScroller(found.main);
        const atBottom = pinBottom && scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 16);
        found.form.insertBefore(this.qbarSlot, beforeNode);
        if (atBottom && scroller) this.pinScrollerBottom(scroller);
    }

    pinScrollerBottom(scroller) {
        if (!scroller) return;
        scroller.scrollTop = scroller.scrollHeight;
        if (this.pinRaf) cancelAnimationFrame(this.pinRaf);
        this.pinRaf = requestAnimationFrame(() => {
            this.pinRaf = 0;
            if (this.running && scroller.isConnected) scroller.scrollTop = scroller.scrollHeight;
        });
    }

    renderQuestionBar(cid, detected, main) {
        // Finding 3: 0 px when idle — remove the slot completely when there is no active question!
        if (!this.settings.showQuestionBar || !detected) {
            this.removeQuestionBar();
            return;
        }
        const found = main ? mainChatForm(main) : mainChatForm(findMainChat());
        if (!found) {
            this.removeQuestionBar();
            return;
        }

        const scroller = this.scroller || findMainChatScroller(found.main);
        const wasAtBottom = Boolean(scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 16));

        const key = JSON.stringify([
            cid, detected.turnKey, detected.question, detected.leadIn, detected.targetMessageId,
            detected.options.map(o => [o.key, o.fullText]),
        ]);

        const needCreate = !this.qbarSlot;
        if (needCreate) {
            this.qbarSlot = el("div", "rr-qbar-slot");
            this.qbar = el("div", "rr-qbar");
            this.qbar.setAttribute("role", "region");
            this.qbar.setAttribute("aria-label", "Agent question");
            this.qbar.addEventListener("click", event => this.onQbarClick(event));
            this.qbarSlot.appendChild(this.qbar);
        }

        if (key !== this.lastQbarKey) {
            this.lastQbarKey = key;
            this.qbarWrites++;
            this.qbar.textContent = "";
            this.qbar.setAttribute("data-channel-id", cid);
            this.qbar.setAttribute("data-target-msg", detected.targetMessageId || "");

            // Row 1: "Question:" + up to 2 lines of text + "Show message" & "×"
            const head = el("div", "rr-q-head");
            const left = el("div", "rr-q-left");
            const hasQ = Boolean(detected.question);
            left.appendChild(el("span", "rr-q-tag", hasQ ? "Question:" : "Options:"));
            const displayQ = hasQ ? detected.question : (detected.leadIn || "Pick an option");
            const qText = el("span", "rr-q-text", displayQ);
            qText.title = displayQ;
            left.appendChild(qText);
            head.appendChild(left);

            const actions = el("div", "rr-actions");
            if (detected.targetMessageId) {
                const showBtn = el("button", "rr-jump", "Show message");
                showBtn.type = "button";
                showBtn.setAttribute("data-rr-act", "jump");
                showBtn.title = "Scroll to this message";
                actions.appendChild(showBtn);
            }
            const closeBtn = el("button", "rr-close", "×");
            closeBtn.type = "button";
            closeBtn.setAttribute("data-rr-act", "dismiss");
            closeBtn.setAttribute("aria-label", "Hide for this turn");
            closeBtn.title = "Hide for this turn";
            actions.appendChild(closeBtn);
            head.appendChild(actions);
            this.qbar.appendChild(head);

            // Row 2: wrapping option buttons (max-width: calc(50% - 4px))
            if (detected.options.length) {
                const optsWrap = el("div", "rr-opts");
                for (const opt of detected.options) {
                    const btn = el("button", "rr-opt");
                    btn.type = "button";
                    btn.setAttribute("data-rr-act", "opt");
                    btn.setAttribute("data-rr-key", opt.key);
                    btn.title = 'Insert "' + opt.key + '" into message box (never sends)\n' + opt.key + ") " + opt.fullText;
                    btn.append(
                        el("span", "rr-opt-key", opt.key),
                        el("span", "rr-opt-txt", opt.fullText)
                    );
                    optsWrap.appendChild(btn);
                }
                this.qbar.appendChild(optsWrap);
            }

            this.qbarNote = el("div", "rr-note");
            this.qbarNote.setAttribute("role", "status");
            this.qbar.appendChild(this.qbarNote);
        }

        this.mountQuestionSlot(found, true);
        if (wasAtBottom && scroller) this.pinScrollerBottom(scroller);
    }

    onQbarClick(event) {
        const btn = event.target && event.target.closest && event.target.closest("[data-rr-act]");
        if (!btn || !this.qbar || !this.qbar.contains(btn)) return;
        event.preventDefault();
        event.stopPropagation();
        const act = btn.getAttribute("data-rr-act");
        if (act === "opt") {
            const key = btn.getAttribute("data-rr-key");
            if (key) this.insertOptionLetter(key);
        } else if (act === "jump") {
            this.jumpToQuestion();
        } else if (act === "dismiss") {
            this.dismissCurrentTurn();
        }
    }

    // Inserts the option letter into an EMPTY main-chat composer box (never sends, never reacts).
    // If the box already has text, does nothing and shows a short note.
    insertOptionLetter(letter) {
        const target = mainChatBox();
        if (!target) {
            this.showBarNote("No message box open");
            return false;
        }
        const editor = slateEditor(target.box);
        const before = {model: editor ? editorText(editor) : null, dom: boxText(target.box)};
        const rawExisting = before.model !== null ? before.model : before.dom;
        if (rawExisting.trim().length > 0) {
            this.showBarNote("Box has text: clear it to insert " + letter);
            return false;
        }
        let ok = false;
        try { target.group.emitter.emit("INSERT_TEXT", {plainText: letter}); ok = true; }
        catch (error) { console.error("[ReplyReader] insert text failed", error); }
        try { target.group.emitter.emit("TEXTAREA_FOCUS"); } catch (error) { /* ignore */ }
        if (!target.box.contains(document.activeElement)) { try { target.box.focus(); } catch (error) { /* ignore */ } }
        if (ok) {
            const nowModel = editor ? editorText(editor) : null;
            const nowDom = boxText(target.box);
            if ((editor && landed(before.model, nowModel, letter)) || landed(before.dom, nowDom, letter)) return true;
        }
        this.later(() => {
            const nowModel = editor ? editorText(editor) : null;
            const nowDom = boxText(target.box);
            const took = ok && ((editor && landed(before.model, nowModel, letter)) || landed(before.dom, nowDom, letter));
            if (!took) this.showBarNote('Could not insert "' + letter + '"');
        }, 250);
        return ok;
    }

    showBarNote(text) {
        clearTimeout(this.noteTimer);
        if (!this.qbarNote) return;
        this.qbarNote.textContent = text;
        this.qbarNote.classList.add("rr-note-on");
        this.noteTimer = setTimeout(() => {
            this.noteTimer = 0;
            if (this.qbarNote) {
                this.qbarNote.classList.remove("rr-note-on");
                this.qbarNote.textContent = "";
            }
        }, NOTE_MS);
    }

    // Finding 12: scroll in-DOM message into view, else fall back to Discord's own jumpToMessage / router nav.
    jumpToQuestion() {
        const cid = this.currentChannelId();
        const q = this.activeQuestion;
        if (!cid || !q || !q.targetMessageId || !SAFE_ID_RE.test(cid) || !SAFE_ID_RE.test(String(q.targetMessageId))) return false;
        const targetId = String(q.targetMessageId);
        const main = findMainChat();
        const msgEl = main ? main.querySelector("#chat-messages-" + cid + "-" + targetId) : null;
        if (msgEl && !msgEl.closest(".cp-root")) {
            const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            try { msgEl.scrollIntoView({behavior: reduced ? "auto" : "smooth", block: "center"}); }
            catch (error) { msgEl.scrollIntoView(); }
            for (const old of document.querySelectorAll(".rr-jump-flash")) old.classList.remove("rr-jump-flash");
            msgEl.classList.add("rr-jump-flash");
            clearTimeout(this.flashTimer);
            this.flashTimer = setTimeout(() => {
                this.flashTimer = 0;
                if (msgEl.isConnected) msgEl.classList.remove("rr-jump-flash");
            }, FLASH_MS);
            return true;
        }
        // Fallback 1: Discord's MessageActions.jumpToMessage
        try {
            const mod = BdApi.Webpack.getByKeys("jumpToMessage");
            if (mod && typeof mod.jumpToMessage === "function") {
                mod.jumpToMessage({channelId: cid, messageId: targetId, flash: true});
                return true;
            }
        } catch (error) { /* try router fallback */ }
        // Fallback 2: Discord router transition to /channels/<guild>/<channel>/<message>
        const CS = this.stores.ChannelStore;
        let guildId = null;
        if (CS && typeof CS.getChannel === "function") {
            try {
                const ch = CS.getChannel(cid);
                if (ch && ch.guild_id) guildId = String(ch.guild_id);
                else if (ch && ch.parent_id) {
                    const p = CS.getChannel(ch.parent_id);
                    if (p && p.guild_id) guildId = String(p.guild_id);
                }
            } catch (error) { /* ignore */ }
        }
        const go = this.navFn();
        if (go && guildId) {
            try { go("/channels/" + guildId + "/" + cid + "/" + targetId); return true; }
            catch (error) { /* ignore */ }
        }
        this.showBarNote("Discord changed; this button can't work right now");
        return false;
    }

    dismissCurrentTurn() {
        const cid = this.currentChannelId();
        const q = this.activeQuestion;
        if (!cid || !q) return;
        this.dismissedTurns.set(cid, q.turnKey);
        this.activeQuestion = null;
        this.renderQuestionBar(cid, null, null);
    }
}

// ---- Pure detection, estimation & recognition helpers --------------------------------------

const SAFE_ID_RE = /^[0-9A-Za-z_-]+$/;

function loadSettings() {
    const raw = BdApi.Data.load("ReplyReader", "settings");
    const out = Object.assign({}, DEFAULT_SETTINGS);
    if (raw && typeof raw === "object") {
        for (const k of ["showQuestionBar", "foldEnabled", "foldOnlyBeforeOwnerReply", "joinSplitParts"]) {
            if (typeof raw[k] === "boolean") out[k] = raw[k];
        }
        if (typeof raw.foldThresholdLines === "number" && isFinite(raw.foldThresholdLines)) {
            out.foldThresholdLines = clamp(Math.round(raw.foldThresholdLines), 15, 120);
        }
        if (typeof raw.foldShowLines === "number" && isFinite(raw.foldShowLines)) {
            out.foldShowLines = clamp(Math.round(raw.foldShowLines), 4, 25);
        }
    }
    return out;
}

function getMessagesCollection(store, channelId) {
    if (!store || !channelId || typeof store.getMessages !== "function") return null;
    try { return store.getMessages(String(channelId)) || null; }
    catch (error) { return null; }
}

function extractMessagesArray(col) {
    if (!col) return [];
    if (Array.isArray(col._array)) return col._array;
    if (typeof col.toArray === "function") {
        try {
            const arr = col.toArray();
            if (Array.isArray(arr)) return arr;
        } catch (error) { /* ignore */ }
    }
    if (Array.isArray(col)) return col;
    return [];
}

function toMs(ts) {
    if (ts === null || ts === undefined) return NaN;
    if (typeof ts === "number") return ts;
    if (ts instanceof Date) return ts.getTime();
    if (typeof ts === "object") {
        if (typeof ts.valueOf === "function") {
            const v = ts.valueOf();
            if (typeof v === "number" && isFinite(v)) return v;
        }
        if (typeof ts.toISOString === "function") return Date.parse(ts.toISOString());
    }
    if (typeof ts === "string") return Date.parse(ts);
    return NaN;
}

function editedKey(msg) {
    if (!msg) return "";
    const raw = msg.editedTimestamp !== undefined ? msg.editedTimestamp : msg.edited_timestamp;
    if (raw === null || raw === undefined || raw === "") return "";
    const ms = toMs(raw);
    return isFinite(ms) ? String(ms) : String(raw);
}

function hasWebhookId(msg) {
    return Boolean(msg && (msg.webhookId || msg.webhook_id));
}

function getAuthorName(msg) {
    if (!msg || !msg.author) return "";
    return String(msg.author.username || msg.author.globalName || msg.author.nick || "").trim();
}

function isOwnerMessage(msg, ownerId) {
    if (!ownerId || !msg || !msg.author || hasWebhookId(msg)) return false;
    return String(msg.author.id) === String(ownerId);
}

// Finding 11: require BOTH webhookId and the agent author-name pattern so non-agent webhooks are ignored.
function isAgentMessage(msg, ownerId) {
    if (!msg || isOwnerMessage(msg, ownerId)) return false;
    return hasWebhookId(msg) && AGENT_NAME_RE.test(getAuthorName(msg));
}

function sameAgentAuthor(a, b) {
    const nameA = getAuthorName(a).toLowerCase();
    const nameB = getAuthorName(b).toLowerCase();
    const idA = String((a && a.author && a.author.id) || (a && (a.webhookId || a.webhook_id)) || "");
    const idB = String((b && b.author && b.author.id) || (b && (b.webhookId || b.webhook_id)) || "");
    if (!nameA && !idA) return false;
    if (nameA !== nameB) return false;
    if (idA && idB && idA !== idB) return false;
    return true;
}

function withinJoinWindow(prev, curr) {
    const dt = toMs(curr.timestamp) - toMs(prev.timestamp);
    return isFinite(dt) && dt >= 0 && dt <= JOIN_WINDOW_MS;
}

function isCcdmChannel(cid, messages) {
    if (!cid) return false;
    const state = typeof window !== "undefined" ? window.__ccdmAgentState : null;
    if (state && typeof state.get === "function") {
        try {
            if (state.get(String(cid))) return true;
            const hasData = Boolean(state.generatedAt) || (typeof state.all === "function" && state.all().length > 0);
            if (hasData) return false;
        } catch (error) { /* fall back below */ }
    }
    return Array.isArray(messages) && messages.some(m => hasWebhookId(m) && AGENT_NAME_RE.test(getAuthorName(m)));
}

// Finding 1: ANY reaction from the owner (🇦–🇫, ✅, 👍, etc.) counts as an answer.
function ownerReactedAny(msg) {
    if (!msg || !Array.isArray(msg.reactions)) return false;
    for (const r of msg.reactions) {
        if (r && (r.me || r.me_burst || r.burst_me)) return true;
    }
    return false;
}

function findNextOwnerIdx(ownerMsgIndices, afterIdx) {
    for (let i = 0; i < ownerMsgIndices.length; i++) {
        if (ownerMsgIndices[i] > afterIdx) return ownerMsgIndices[i];
    }
    return -1;
}

function channelMessagesSig(cid, col, msgs, ownerId) {
    const hasMore = col && col.hasMoreAfter ? "1" : "0";
    const jumpId = col && col.jumpTargetId ? String(col.jumpTargetId) : "";
    const parts = [cid, msgs.length, hasMore, jumpId];
    const start = Math.max(0, msgs.length - MAX_STYLED_MESSAGES);
    for (let i = start; i < msgs.length; i++) {
        const m = msgs[i];
        if (!m) continue;
        const rFlag = ownerReactedAny(m) ? "1" : "0";
        parts.push(String(m.id || "") + ":" + editedKey(m) + ":" + rFlag);
    }
    return parts.join("|");
}

// Finding 2b: estimate rendered lines from text + chat width (no DOM height measuring).
function estimateChatTextWidth(scroller, main) {
    const node = scroller || main;
    const rawW = node && node.clientWidth ? node.clientWidth : 740;
    return clamp(rawW - 96, 240, 1200);
}

function estimateRenderedLines(content, chatWidthPx) {
    const raw = String(content || "").replace(/\r\n?/g, "\n").split("\n");
    const charsPerLine = Math.max(28, Math.floor((chatWidthPx || 640) / CHAR_WIDTH_PX));
    let total = 0;
    let fenceChar = null, fenceLen = 0;

    for (let i = 0; i < raw.length; i++) {
        const line = raw[i];
        const fm = /^\s*(`{3,}|~{3,})/.exec(line);
        if (fm) {
            const ch = fm[1][0], len = fm[1].length;
            if (!fenceChar) {
                const rest = line.slice(fm[0].length);
                if (rest.includes(fm[1])) { total += 1; continue; }
                fenceChar = ch;
                fenceLen = len;
                total += 1; // top/bottom code-block chrome
            } else if (ch === fenceChar && len >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
                fenceChar = null;
                fenceLen = 0;
            }
            continue;
        }
        if (fenceChar) {
            total += 1; // code blocks scroll horizontally rather than wrapping
            continue;
        }
        const trimmed = line.trim();
        if (!trimmed) { total += 1; continue; }
        const visible = trimmed
            .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
            .replace(/\*\*([^*]+)\*\*/g, "$1")
            .replace(/__([^_]+)__/g, "$1")
            .replace(/`([^`]+)`/g, "$1");
        total += Math.max(1, Math.ceil(visible.length / charsPerLine));
    }
    return total;
}

// Removes fenced code blocks (``` or ~~~) so options and questions inside code examples are ignored.
function stripCodeFenceLines(content) {
    const raw = String(content || "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let fenceChar = null, fenceLen = 0;
    for (let i = 0; i < raw.length; i++) {
        const line = raw[i];
        const fm = /^\s*(`{3,}|~{3,})/.exec(line);
        if (fm) {
            const ch = fm[1][0], len = fm[1].length;
            if (!fenceChar) {
                const rest = line.slice(fm[0].length);
                if (rest.includes(fm[1])) continue;
                fenceChar = ch;
                fenceLen = len;
            } else if (ch === fenceChar && len >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
                fenceChar = null;
                fenceLen = 0;
            }
            continue;
        }
        if (fenceChar) continue;
        out.push(line);
    }
    return out;
}

function cleanMarkdown(text) {
    return String(text || "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/^\*+\s*/, "")
        .replace(/\s*\*+$/, "")
        .replace(/\s+/g, " ")
        .trim();
}

function truncateText(text, max) {
    const s = String(text || "");
    if (s.length <= max) return s;
    return s.slice(0, max - 1).trimEnd() + "…";
}

// Strip URLs (so query strings like ?tab=1 never match) and neutralize "?" inside inline `code`.
function maskCodeAndLinks(line) {
    return String(line || "")
        .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]+\)/gi, "$1")
        .replace(/https?:\/\/\S+/gi, "")
        .replace(/`([^`]+)`/g, (_, inner) => inner.replace(/\?/g, " "));
}

function isQuestionLine(line) {
    const masked = maskCodeAndLinks(line).trim();
    if (!masked) return false;
    const stripped = masked.replace(/[*_`'")\]]+$/g, "").trim();
    if (!stripped.endsWith("?")) return false;
    const beforeQ = stripped.slice(0, -1).replace(/[^0-9A-Za-z]/g, "");
    return beforeQ.length >= 2;
}

// Extracts the LAST sentence ending in "?" from a line (ignoring inline code and URLs).
function extractQuestionSentence(line) {
    const masked = maskCodeAndLinks(line)
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s+/, "")
        .replace(/^[-*•]\s+/, "")
        .trim();
    if (!masked || !masked.includes("?")) return null;
    // Match sentence segments ending in '?' followed by end-of-line, whitespace, or closing punctuation/markdown
    const re = /(?:^|[.!]\s+)([^.!?\n]*?\?)(?=\s|$|[*_`'")\]])/g;
    let last = null;
    let m;
    while ((m = re.exec(masked)) !== null) {
        const cand = cleanMarkdown(m[1]).replace(/^[(\["']+/, "").trim();
        const beforeQ = cand.slice(0, -1).replace(/[^0-9A-Za-z]/g, "");
        if (cand.endsWith("?") && beforeQ.length >= 2) last = cand;
    }
    return last;
}

function cleanQuestionText(line) {
    let s = String(line || "").trim();
    s = s.replace(/^#{1,6}\s+/, "").replace(/^>\s+/, "").replace(/^[-*•]\s+/, "");
    return cleanMarkdown(s);
}

function parseOptionLine(line) {
    let m = EMOJI_OPT_RE.exec(line);
    if (m) {
        const key = EMOJI_TO_LETTER[m[1]];
        const fullText = cleanMarkdown(m[2]);
        if (key && fullText) return {kind: "emoji", key, delim: "emoji", fullText};
    }
    m = LETTER_OPT_RE.exec(line);
    if (m) {
        const fullText = cleanMarkdown(m[3]);
        if (fullText) return {kind: "letter", key: m[1], delim: m[2], fullText};
    }
    m = NUMBER_OPT_RE.exec(line);
    if (m) {
        const fullText = cleanMarkdown(m[3]);
        if (fullText) return {kind: "number", key: m[1], delim: m[2], fullText};
    }
    return null;
}

// Findings 4, 5, 6 + detector statistics "?" rule:
// - Accepts A-F and 🇦-🇫 options (and 1-4 only when no lettered/emoji group exists AND '?' sits within 2 lines)
// - Keeps option groups open across description lines (up to 12 lines), closing on 2 blank lines, heading, or '?' line
// - Accepts any end-of-line '?' anywhere in span OR any sentence ending in '?' within the last 6 non-empty lines (ignoring code & links)
function detectQuestionAndOptions(spanMessages) {
    if (!Array.isArray(spanMessages) || !spanMessages.length) return null;

    const lines = [];
    for (const msg of spanMessages) {
        const mid = String(msg.id || "");
        const contentLines = stripCodeFenceLines(msg.content || "");
        for (const text of contentLines) lines.push({text, messageId: mid});
    }
    if (!lines.length) return null;

    // 1. Collect candidate option groups across all messages in the span
    const groups = [];
    let current = null;

    const finishGroup = () => {
        if (current && !current.disqualified && current.items.length >= 2) {
            groups.push(current);
        }
        current = null;
    };

    for (let i = 0; i < lines.length; i++) {
        const {text, messageId} = lines[i];
        const parsed = parseOptionLine(text);
        if (parsed) {
            const seq = parsed.kind === "number" ? NUMBER_KEYS : LETTER_KEYS;
            const pos = seq.indexOf(parsed.key);
            if (pos === 0) {
                finishGroup();
                current = {
                    kind: parsed.kind,
                    delim: parsed.delim,
                    items: [Object.assign({}, parsed, {messageId, lineIndex: i})],
                    startLineIndex: i,
                    endLineIndex: i,
                    disqualified: false,
                    linesSinceLastOpt: 0,
                    consecutiveBlanks: 0,
                };
            } else if (current && current.kind === parsed.kind && !current.disqualified && pos === current.items.length) {
                current.items.push(Object.assign({}, parsed, {messageId, lineIndex: i}));
                current.endLineIndex = i;
                current.linesSinceLastOpt = 0;
                current.consecutiveBlanks = 0;
            }
            continue;
        }

        if (current) {
            if ((current.kind === "letter" && LETTER_CONT_RE.test(text)) ||
                (current.kind === "number" && NUMBER_CONT_RE.test(text))) {
                current.disqualified = true;
                continue;
            }
            if (!text.trim()) {
                current.consecutiveBlanks++;
                current.linesSinceLastOpt++;
                if (current.consecutiveBlanks >= 2 || current.linesSinceLastOpt > MAX_OPT_GAP_LINES) finishGroup();
            } else if (HEADING_RE.test(text) || isQuestionLine(text)) {
                finishGroup();
            } else {
                current.consecutiveBlanks = 0;
                current.linesSinceLastOpt++;
                if (current.linesSinceLastOpt > MAX_OPT_GAP_LINES) finishGroup();
            }
        }
    }
    finishGroup();

    // Helper: check if a non-option line ending in "?" sits within 2 non-empty lines before or after a numbered group
    const hasQuestionNearGroup = grp => {
        let seen = 0;
        for (let k = grp.startLineIndex - 1; k >= 0 && seen < 2; k--) {
            const t = lines[k].text.trim();
            if (!t) continue;
            seen++;
            if (!parseOptionLine(t) && isQuestionLine(t)) return true;
        }
        seen = 0;
        for (let k = grp.endLineIndex + 1; k < lines.length && seen < 2; k++) {
            const t = lines[k].text.trim();
            if (!t) continue;
            seen++;
            if (!parseOptionLine(t) && isQuestionLine(t)) return true;
        }
        return false;
    };

    // Finding 4: ALWAYS prefer lettered or emoji groups whatever their position;
    // accept a numbered group ONLY when nothing lettered/emoji exists AND a '?' line sits within 2 lines.
    let chosenGroup = null;
    const letterOrEmoji = groups.filter(g => g.kind === "emoji" || g.kind === "letter");
    if (letterOrEmoji.length) {
        chosenGroup = letterOrEmoji[letterOrEmoji.length - 1];
    } else {
        const numGroups = groups.filter(g => g.kind === "number");
        for (let g = numGroups.length - 1; g >= 0; g--) {
            if (hasQuestionNearGroup(numGroups[g])) {
                chosenGroup = numGroups[g];
                break;
            }
        }
    }

    const optionLineIndices = new Set();
    if (chosenGroup) {
        for (const item of chosenGroup.items) optionLineIndices.add(item.lineIndex);
    }

    // 2. Question detection:
    //    - Any non-option line ending with '?' anywhere in the span (newest wins)
    //    - PLUS any mid-line sentence ending in '?' within the last 6 non-empty non-option lines (ignoring code & links)
    const lastNonEmptySet = new Set();
    let nonEmptyCount = 0;
    for (let i = lines.length - 1; i >= 0 && nonEmptyCount < LAST_Q_WINDOW_LINES; i--) {
        if (!lines[i].text.trim()) continue;
        nonEmptyCount++;
        lastNonEmptySet.add(i);
    }

    let question = null;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (optionLineIndices.has(i)) continue;
        if (isQuestionLine(lines[i].text)) {
            question = {text: cleanQuestionText(lines[i].text), messageId: lines[i].messageId};
            break;
        }
        if (lastNonEmptySet.has(i)) {
            const sent = extractQuestionSentence(lines[i].text);
            if (sent) {
                question = {text: sent, messageId: lines[i].messageId};
                break;
            }
        }
    }

    if (!chosenGroup && !question) return null;

    let leadIn = "";
    if (chosenGroup && !question) {
        for (let k = chosenGroup.startLineIndex - 1; k >= 0; k--) {
            const t = cleanQuestionText(lines[k].text);
            if (t) { leadIn = truncateText(t, 120); break; }
        }
    }

    const options = chosenGroup ? chosenGroup.items.map(o => ({
        key: o.key,
        fullText: o.fullText,
        messageId: o.messageId,
    })) : [];

    const lastMsg = spanMessages[spanMessages.length - 1];
    const turnKey = String(lastMsg.id || "") + ":" + editedKey(lastMsg) + ":" + spanMessages.length;
    const targetMessageId = options.length ? options[0].messageId : (question ? question.messageId : String(lastMsg.id || ""));

    return {
        question: question ? question.text : "",
        leadIn,
        options,
        targetMessageId,
        turnKey,
    };
}

// ---- Dynamic CSS generator (Finding 7: cheap ID-based selectors, tight header/avatar selectors) ----

function buildDynamicCss(folds, joins, hiddenContinuations) {
    if (!folds.length && !joins.length && !hiddenContinuations.length) return "";
    const rules = ["/* Generated by ReplyReader v1.1.1 */"];

    // W6: live Discord already groups consecutive webhook messages without repeating headers/avatars,
    // so joining split parts only tightens vertical spacing.
    if (joins.length) {
        const prevDivSels = [];
        const currItemSels = [];
        const currDivSels = [];
        for (const j of joins) {
            const prevSel = "#chat-messages-" + j.cid + "-" + j.prevId + ":not(.cp-root *)";
            const currSel = "#chat-messages-" + j.cid + "-" + j.id + ":not(.cp-root *)";
            prevDivSels.push(prevSel + " > div");
            currItemSels.push(currSel);
            currDivSels.push(currSel + " > div");
        }
        rules.push(prevDivSels.join(",\n") + " { padding-bottom: 2px !important; margin-bottom: 0 !important; }");
        rules.push(currItemSels.join(",\n") + " { margin-top: 0 !important; padding-top: 0 !important; }");
        rules.push(currDivSels.join(",\n") + " { margin-top: 0 !important; padding-top: 2px !important; }");
    }

    if (hiddenContinuations.length) {
        const hideSels = hiddenContinuations.map(h => "#chat-messages-" + h.cid + "-" + h.id + ":not(.cp-root *)");
        rules.push(hideSels.join(",\n") + " { display: none !important; }");
    }

    if (folds.length) {
        const contentBaseSels = [];
        const pillBaseSels = [];
        const pillHoverSels = [];
        for (const f of folds) {
            const msgSel = "#chat-messages-" + f.cid + "-" + f.id + ":not(.cp-root *)";
            const contentSel = "#message-content-" + f.id + ":not(.cp-root *)";
            contentBaseSels.push(contentSel);
            pillBaseSels.push(msgSel + "::after");
            pillHoverSels.push(msgSel + ":hover::after");
            rules.push(contentSel + " { max-height: " + f.foldPx + "px !important; }");
            rules.push(msgSel + '::after { content: "Show all (' + f.lines + ' lines)" !important; }');
        }
        rules.push(
            contentBaseSels.join(",\n") +
            " { overflow: hidden !important; -webkit-mask-image: linear-gradient(180deg, #000 0%, #000 calc(100% - 52px), transparent 100%) !important; mask-image: linear-gradient(180deg, #000 0%, #000 calc(100% - 52px), transparent 100%) !important; cursor: pointer; }"
        );
        rules.push(
            pillBaseSels.join(",\n") +
            ' { display: inline-flex !important; align-items: center !important; height: 22px !important; margin: 4px 0 6px 72px !important; padding: 0 10px !important; border-radius: 11px !important; font: 600 11.5px/22px var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif) !important; color: #7fe0b3 !important; background: rgba(16, 24, 30, 0.94) !important; border: 1px solid rgba(63, 207, 142, 0.42) !important; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35) !important; cursor: pointer !important; user-select: none !important; pointer-events: auto !important; }'
        );
        rules.push(
            pillHoverSels.join(",\n") +
            " { color: #ffffff !important; background: rgba(42, 157, 143, 0.44) !important; border-color: rgba(63, 207, 142, 0.72) !important; }"
        );
    }

    return rules.join("\n");
}

// ---- Main-chat DOM & message box helpers ---------------------------------------------------

function findMainChat() {
    return [...document.querySelectorAll('main[class*="chatContent"]')].find(
        m => !m.closest(".cp-root") && m.getBoundingClientRect().width > 0
    ) || null;
}

function findMainChatScroller(main) {
    const m = main || findMainChat();
    if (!m) return null;
    return m.querySelector('[class*="scroller_"]') || m;
}

const MSG_ITEM_SEL = '[class*="messageListItem"], [id^="chat-messages-"], [class*="message_"]';

// W6 Finding 7 (w4-10): skip inline message-edit forms inside message items; prefer the composer form
// directly after messagesWrapper_ or containing channelTextArea_.
function mainChatForm(main) {
    const m = main || findMainChat();
    if (!m) return null;
    const scope = m.parentElement || m;
    const forms = [...scope.querySelectorAll("form")].filter(f =>
        !f.closest(".cp-root") && !f.closest(MSG_ITEM_SEL) &&
        (m.contains(f) || f.parentElement === m.parentElement)
    );
    if (!forms.length) return null;
    const afterWrapper = forms.find(f =>
        f.previousElementSibling && /messagesWrapper_/.test(String(f.previousElementSibling.className || ""))
    );
    const form = afterWrapper
        || [...forms].reverse().find(f => f.querySelector('[class*="channelTextArea_"]'))
        || forms[forms.length - 1];
    const area = form.querySelector('[class*="channelTextArea_"]') || form.querySelector('[role="textbox"][contenteditable="true"]');
    let anchor = area;
    while (anchor && anchor.parentElement && anchor.parentElement !== form) anchor = anchor.parentElement;
    while (anchor && anchor.previousElementSibling &&
        /attachedBars_|channelAttachmentArea_/.test(String(anchor.previousElementSibling.className || ""))) {
        anchor = anchor.previousElementSibling;
    }
    return {main: m, form, anchor: anchor || form.firstChild};
}

// Finding 10: look for the composer textbox strictly inside mainChatForm().form so an open message-edit box is never matched.
function mainChatBox() {
    const found = mainChatForm();
    if (!found || !found.form) return null;
    const box = found.form.querySelector('[role="textbox"][contenteditable="true"]');
    if (!box) return null;
    const key = Object.keys(found.main).find(k => k.startsWith("__reactFiber"));
    let fiber = key && found.main[key];
    for (let depth = 0; fiber && depth < 25; depth++, fiber = fiber.return) {
        const ref = fiber.stateNode && fiber.stateNode.dispatchGroupRef;
        const group = ref && ref.current;
        if (group && group.emitter && typeof group.emitter.emit === "function" && typeof group.emitter.listeners === "function") {
            return group.emitter.listeners("INSERT_TEXT").length ? {main: found.main, box, group} : null;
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

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = clsStr(className);
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
}

function clsStr(s) { return String(s || ""); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// Expose pure detector for fixture testing in headless harness
ReplyReader.detectQuestionAndOptions = detectQuestionAndOptions;
ReplyReader.estimateRenderedLines = estimateRenderedLines;

module.exports = ReplyReader;

const CSS = `
/* All ReplyReader UI rules scoped under .rr-qbar-slot, .rr-settings, or .rr-jump-flash.
   Finding 9: no z-index on .rr-qbar-slot so Discord's @mention / emoji / "/" popups always sit on top.
   Finding 3: slot is removed when idle (0 px), wraps cleanly up to ~110 px max height when active. */
.rr-qbar-slot { flex: none; margin: 0 0 6px 0; box-sizing: border-box; position: relative; }
.rr-qbar-slot *, .rr-qbar-slot *::before, .rr-qbar-slot *::after { box-sizing: border-box; }
.rr-qbar-slot .rr-qbar { display: flex; flex-direction: column; gap: 6px; padding: 7px 9px 7px 11px;
  max-height: 112px; overflow-y: auto; scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.16) transparent;
  border-radius: 9px; user-select: none;
  font: 500 12px/1.35 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  color: #ecf0f3;
  background: linear-gradient(180deg, rgba(18, 25, 32, 0.96), rgba(11, 15, 20, 0.96));
  border: 1px solid rgba(63, 207, 142, 0.34);
  box-shadow: 0 4px 14px -4px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.05); }
.rr-qbar-slot button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer; font: inherit; color: inherit; -webkit-tap-highlight-color: transparent; }

.rr-qbar-slot .rr-q-head { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.rr-qbar-slot .rr-q-left { flex: 1 1 auto; min-width: 0; display: flex; align-items: baseline; gap: 6px; }
.rr-qbar-slot .rr-q-tag { flex: none; font-size: 11px; font-weight: 700; color: #7fe0b3; letter-spacing: 0.01em; white-space: nowrap; }
.rr-qbar-slot .rr-q-text { flex: 1 1 auto; min-width: 0; color: #f2f5f8; font-weight: 600; font-size: 12px; line-height: 1.35;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }

.rr-qbar-slot .rr-actions { flex: none; margin-left: auto; display: inline-flex; align-items: center; gap: 4px; }
.rr-qbar-slot .rr-jump { height: 22px; padding: 0 8px; border-radius: 6px; font-size: 11px; font-weight: 600; white-space: nowrap;
  color: #c7d0d9; background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(255, 255, 255, 0.11);
  transition: background-color 110ms ease, color 110ms ease; }
.rr-qbar-slot .rr-jump:hover { color: #fff; background: rgba(255, 255, 255, 0.14); }
.rr-qbar-slot .rr-close { width: 22px; height: 22px; border-radius: 6px; font-size: 15px; color: #8c98a4;
  transition: background-color 110ms ease, color 110ms ease; }
.rr-qbar-slot .rr-close:hover { color: #fff; background: rgba(255, 255, 255, 0.1); }
.rr-qbar-slot .rr-jump:focus-visible, .rr-qbar-slot .rr-close:focus-visible { outline: 1.5px solid #45c2b1; outline-offset: 1px; }

.rr-qbar-slot .rr-opts { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 8px; min-width: 0; }
.rr-qbar-slot .rr-opt { flex: 0 1 auto; max-width: calc(50% - 4px); min-width: 0; height: 24px; padding: 0 9px 0 4px; gap: 6px;
  border-radius: 12px; overflow: hidden; background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(255, 255, 255, 0.13);
  color: #dce3ea; transition: background-color 110ms ease, border-color 110ms ease, color 110ms ease; }
.rr-qbar-slot .rr-opt:hover { background: rgba(42, 157, 143, 0.34); border-color: rgba(63, 207, 142, 0.65); color: #fff; }
.rr-qbar-slot .rr-opt:focus-visible { outline: 1.5px solid #45c2b1; outline-offset: 1px; }
.rr-qbar-slot .rr-opt-key { flex: none; min-width: 17px; height: 17px; padding: 0 4px; border-radius: 8.5px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 10.5px; font-weight: 700; color: #07160f; background: #3fcf8e; }
.rr-qbar-slot .rr-opt-txt { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; }

.rr-qbar-slot .rr-note { display: none; padding: 3px 8px; border-radius: 6px; font-size: 11px; font-weight: 600;
  color: #f7cb7c; background: rgba(243, 178, 62, 0.14); border: 1px solid rgba(243, 178, 62, 0.42); align-self: flex-start; }
.rr-qbar-slot .rr-note.rr-note-on { display: inline-flex; }

/* Jump flash highlight */
.rr-jump-flash { border-radius: 8px; box-shadow: inset 3px 0 0 #3fcf8e, 0 0 0 1px rgba(63, 207, 142, 0.4);
  background: rgba(63, 207, 142, 0.1) !important; transition: background-color 350ms ease, box-shadow 350ms ease; }

/* BetterDiscord plugin settings panel */
.rr-settings { display: flex; flex-direction: column; gap: 10px; padding: 4px 2px;
  font: 13px/1.4 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif); color: #e4e9ee; }
.rr-settings .rr-set-row { display: flex; align-items: center; justify-content: space-between; gap: 14px;
  padding: 9px 11px; border-radius: 8px; background: rgba(16, 22, 29, 0.85); border: 1px solid rgba(255, 255, 255, 0.09); cursor: pointer; }
.rr-settings .rr-set-row.rr-set-dis { opacity: 0.48; cursor: default; }
.rr-settings .rr-set-info { flex: 1 1 auto; min-width: 0; }
.rr-settings .rr-set-title { font-weight: 600; color: #f2f5f8; font-size: 13px; }
.rr-settings .rr-set-desc { margin-top: 2px; font-size: 11.5px; color: #9aa5b1; }
.rr-settings .rr-set-chk { flex: none; width: 17px; height: 17px; accent-color: #3fcf8e; cursor: pointer; }
.rr-settings .rr-set-num { flex: none; width: 64px; height: 28px; padding: 0 8px; border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(0, 0, 0, 0.36); color: #fff; font: inherit; text-align: right; }

@media (prefers-reduced-motion: reduce) {
  .rr-qbar-slot .rr-qbar, .rr-qbar-slot .rr-qbar *, .rr-jump-flash { transition: none !important; animation: none !important; }
}
`;
