/**
 * @name UsagePanel
 * @author CCDM
 * @version 1.12.1
 * @description Floating always-on-top panel showing CCDM usage stats (Claude, Codex, Antigravity) and Usage Report extras. Reads a local JSON file; makes no network requests.
 */

const REFRESH_MS = 30000;      // re-read usage.json this often
const STALE_MIN = 25;          // generated_at older than this = stale
const REPORT_STALE_MIN = 45;   // report.fetched_at older than this = show "as of" marker
const HIGH = 80;               // percent at which a limit counts as "near"
const MARGIN = 8;              // keep this many px between panel and window edge
const MIN_W = 260, MIN_H = 140;
const CARD_GAP = 8;            // px between the docked circle and its hover card
const DOCK_SIZE = 32;          // docked circle, the size of Discord's Invite button
const DOCK_GAP = 8;            // px between the docked circles and the Invite button
const DOCK_POLL_MS = 1000;     // re-check the server header this often (it comes and goes with the view)
const DEFAULT_DOCK = {x: 296, y: 41}; // dock when Discord's server header is absent and no spot is known yet

module.exports = class UsagePanel {
    constructor() {
        this.fs = require("fs");
        this.path = require("path");
        this.dataFile = this.path.join(BdApi.Plugins.folder, "..", "usage-panel", "usage.json");
        this.root = null;
        this.timer = null;
        this.data = null;      // last good parsed file
        this.raw = null;       // last raw text, to skip re-parsing an unchanged file
        this.error = null;     // "missing" | "invalid" | null
        this.state = Object.assign({x: null, y: 80, right: null, w: null, h: null, collapsed: false, mode: "float", view: "status", folds: {}},
            BdApi.Data.load("UsagePanel", "state") || {});
        if (this.state.mode !== "attached") this.state.mode = "float";
        if (this.state.closed) { // v1.0 stored folded accounts under "closed"
            for (const name of Object.keys(this.state.closed)) if (this.state.closed[name]) this.state.folds["a:" + name] = true;
            delete this.state.closed;
        }
        this.onResize = () => {
            if (this.raf) return;
            this.raf = requestAnimationFrame(() => { this.raf = 0; if (this.root) this.place(); });
        };
        this.onVisible = () => { if (!document.hidden) this.refresh(); };
        // Header / sidebar size changes (sidebar drag, window resize) re-place the docked circle on the next frame.
        this.dockObserver = typeof ResizeObserver === "function" ? new ResizeObserver(this.onResize) : null;
        this.dockHeader = null;
    }

    start() {
        if (this.root) this.stop(); // started twice: undo the first one fully
        BdApi.DOM.addStyle("UsagePanel", CSS);
        this.root = el("div", "up-root");
        this.root.setAttribute("role", "region");
        this.root.setAttribute("aria-label", "AI usage limits");
        this.root.addEventListener("click", event => this.onClick(event));
        this.root.addEventListener("keydown", event => this.onKey(event));
        this.root.addEventListener("mousedown", event => this.onMouseDown(event));
        this.root.addEventListener("dblclick", event => {
            // A double click on the circle can land its second click on the freshly opened header; ignore that one.
            if (performance.now() - (this.toggledAt || 0) < 500) return;
            if (event.target.closest(".up-header") && !event.target.closest("button")) this.toggleCollapsed();
        });
        document.body.appendChild(this.root);
        window.addEventListener("resize", this.onResize);
        // ChannelPanes hiding / showing the sidebar moves the circle at once (the 1 s dock check is for header changes).
        this.barObserver = new MutationObserver(this.onResize);
        this.barObserver.observe(document.documentElement, {attributes: true, attributeFilter: ["data-cv-nosidebar"]});
        document.addEventListener("visibilitychange", this.onVisible);
        this._dkStart = true;
        this.refresh();
        this._dkStart = false;
        this.timer = setInterval(() => { if (!document.hidden) this.refresh(); }, REFRESH_MS);
        this.dockTimer = setInterval(() => this.watchDock(), DOCK_POLL_MS);
    }

    stop() {
        clearInterval(this.timer);
        clearInterval(this.dockTimer);
        if (this.dockObserver) this.dockObserver.disconnect();
        if (this.barObserver) this.barObserver.disconnect();
        this.barObserver = null;
        this.dockHeader = null;
        if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = 0; this.save(); }
        if (this.raf) cancelAnimationFrame(this.raf);
        this.raf = 0;
        window.removeEventListener("resize", this.onResize);
        document.removeEventListener("visibilitychange", this.onVisible);
        if (this.cleanupPointer) this.cleanupPointer();
        BdApi.DOM.removeStyle("UsagePanel"); // data-cv-palette on <html> belongs to ControlsPanel since 1.10.0: never touched here
        if (window.__dcDock) {
            const dock = dkDock();
            dock.hint(false);
            if (this.root) dock.release("usage");
        }
        if (this.root) this.root.remove();
        this.root = null;
    }

    save() { BdApi.Data.save("UsagePanel", "state", this.state); }

    refresh() { this.load(); this.render(); }

    // Touching this file makes the background job (launchd WatchPaths) copy CCDM's
    // newest result into usage.json straight away; re-read once it has had time to run.
    requestExport() {
        try { this.fs.writeFileSync(this.path.join(this.path.dirname(this.dataFile), "refresh-request"), String(Date.now())); }
        catch (error) { return; }
        for (const delay of [1500, 4000]) setTimeout(() => { if (this.root) this.refresh(); }, delay);
    }

    // Reads usage.json. A failed read keeps the last good data and records why.
    load() {
        let text;
        try { text = String(this.fs.readFileSync(this.dataFile, "utf8")); }
        catch (error) { this.error = "missing"; this.raw = null; return; }
        if (text === this.raw && this.data) { this.error = null; return; }
        try {
            const parsed = JSON.parse(text);
            if (!parsed || !Array.isArray(parsed.cards)) throw new Error("no cards");
            this.data = parsed; this.raw = text; this.error = null;
        } catch (error) { this.error = "invalid"; this.raw = null; }
    }

    // ---- state helpers -------------------------------------------------

    folded(key, def) {
        if (key in this.state.folds) return !!this.state.folds[key];
        if (def !== undefined) return !!def;
        return key.startsWith("s:") || key === "sec:none"; // status rows and "No data" start folded
    }

    toggleFold(key, def) { this.state.folds[key] = !this.folded(key, def); this.save(); this.render(); }

    // Collapsing sends the circle to its dock in Discord's server header; expanding opens the panel at its own
    // remembered position and size (x / right / y / w / h). The two never move each other.
    toggleCollapsed() {
        const root = this.root;
        const hadFocus = root.contains(document.activeElement);
        this.state.collapsed = !this.state.collapsed;
        this.toggledAt = performance.now();
        this.save();
        this.render();
        if (hadFocus) {
            const target = root.querySelector(this.state.collapsed ? ".up-orb" : ".up-toggle");
            if (target) target.focus();
        }
        if (!this.state.collapsed) this.grow();
    }

    // Writes state a second later, so a stream of dock moves (dragging Discord's sidebar edge) is one write.
    saveSoon() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => { this.saveTimer = 0; this.save(); }, 1000);
    }

    // One short scale/fade when the panel opens (skipped for reduced motion).
    grow() {
        if (!this.root.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        this.root.animate([{opacity: 0.35, transform: "scale(0.9)"}, {opacity: 1, transform: "none"}], {duration: 140, easing: "ease-out"});
    }

    toggleMode() {
        this.state.mode = this.state.mode === "attached" ? "float" : "attached";
        this.save();
        this.render();
    }

    // ---- events (delegated, so re-rendering never loses listeners) -----

    onClick(event) {
        const target = event.target.closest("[data-act]");
        if (target && this.root.contains(target)) {
            const act = target.getAttribute("data-act");
            if (act === "fold") this.toggleFold(target.getAttribute("data-fold"), target.hasAttribute("data-fold-def") ? true : undefined);
            else if (act === "collapse") this.toggleCollapsed();
            else if (act === "mode") this.toggleMode();
            else if (act === "col") dkDock().toggleColumn("usage");
            else if (act === "view") { this.state.view = target.getAttribute("data-view"); this.save(); this.render(); }
            else if (act === "refresh") { this.raw = null; this.refresh(); this.requestExport(); }
            return;
        }
        if (this.root.classList.contains("dk-tab") && event.target.closest(".up-header") && !event.target.closest("button")) {
            if (this._dragMoved) { this._dragMoved = false; return; }
            this.toggledAt = performance.now();
            dkDock().open("usage");
        }
    }

    onKey(event) {
        const target = event.target;
        if ((event.key === "Enter" || event.key === " ") && target.classList.contains("up-header") && this.root.classList.contains("dk-tab")) {
            event.preventDefault();
            this.toggledAt = performance.now();
            dkDock().open("usage");
            return;
        }
        if ((event.key === "Enter" || event.key === " ") && target.getAttribute("role") === "button" && target.hasAttribute("data-act")) {
            event.preventDefault();
            target.click();
            return;
        }
        if (event.key === "Escape" && !this.state.collapsed) {
            event.preventDefault();
            this.toggleCollapsed(); // moves focus to the circle
            return;
        }
        if (target.classList.contains("up-header") && event.key.startsWith("Arrow")) {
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
        if (event.target.closest(".up-grip")) return this.startResize(event);
        if (event.target.closest(".up-header") && !event.target.closest("button")) return this.startDrag(event);
    }

    // Moves the panel so its top-left is at (left, top), then remembers which edge it is closer to,
    // so it stays put relative to that edge when the Discord window is resized.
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
                this.render();
                offX = Math.min(offX, Math.max(24, this.root.offsetWidth - 24));
            }
            moved = true;
            this.root.classList.add("up-dragging");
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
            this.root.classList.remove("up-dragging");
            if (!moved) return;
            if (shouldAttach) {
                this.state.x = prevPos.x; this.state.right = prevPos.right; this.state.y = prevPos.y;
                this.state.mode = "attached";
                this._dropSlot = dropSlot;
                this.save();
                this.render();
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
            if (!moved) { this.state.x = Math.round(box.left); this.state.right = null; moved = true; } // pin the left edge while resizing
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

    // Applies size and position, clamped so the whole panel stays inside the window.
    // Expanded: the panel at its saved position and size. Collapsed: the circle in its dock (placeDocked).
    place() {
        const root = this.root, W = window.innerWidth, H = window.innerHeight;
        if (this.state.collapsed) {
            if (window.__dcDock) { const dock = dkDock(); if (dock.has("usage")) dock.detach("usage"); }
            root.classList.remove("up-attached");
            return this.placeDocked(W, H);
        }
        if (this.state.mode === "attached") {
            if (this.dockHeader) this.observeDock(null);
            root.classList.add("up-attached");
            for (const prop of ["left", "top", "right", "width", "height", "maxWidth", "maxHeight"]) {
                if (root.style[prop]) root.style[prop] = "";
            }
            const dropSlot = this._dropSlot || undefined;
            this._dropSlot = null;
            dkDock().attach("usage", {el: root, order: 10, flex: "0 1 auto", minH: 120, restore: !!this._dkStart, slot: dropSlot});
            return;
        }
        if (window.__dcDock) { const dock = dkDock(); if (dock.has("usage")) dock.detach("usage"); }
        root.classList.remove("up-attached");
        if (this.dockHeader) this.observeDock(null); // nothing to track while the panel is open
        root.style.maxWidth = Math.max(MIN_W, W - 2 * MARGIN) + "px";
        root.style.maxHeight = Math.max(60, H - 2 * MARGIN) + "px";
        root.style.width = this.state.w ? clamp(this.state.w, MIN_W, W - 2 * MARGIN) + "px" : "";
        root.style.height = this.state.h ? clamp(this.state.h, MIN_H, H - 2 * MARGIN) + "px" : "";
        const width = root.offsetWidth, height = root.offsetHeight;
        let x = this.state.right !== null && this.state.right !== undefined ? W - width - this.state.right
            : this.state.x !== null && this.state.x !== undefined ? this.state.x : W - width - 24;
        x = clamp(x, MARGIN, W - width - MARGIN);
        const y = clamp(this.state.y, MARGIN, H - height - MARGIN);
        root.style.left = x + "px";
        root.style.top = y + "px";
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

    // Top-left of the docked circle. The panels share one row, left to right: Controls, Health, Usage. Inside a
    // server it sits in Discord's server header (the bar with the server name and the Invite button), vertically
    // centred: UsagePanel rightmost, its right edge DOCK_GAP left of the Invite button (or DOCK_GAP inside the
    // header's right edge when there is no Invite button); HealthPanel and ControlsPanel line up to its left.
    // Class names carry hashed suffixes, so match by prefix.
    // Without a header (DMs, settings) the circle stays at the last spot seen, kept in state.dock.
    dockSpot(W, H) {
        // Sidebar hidden (ChannelPanes sets data-cv-nosidebar): last in the title bar row (x 180, 30 px a slot) right of
        // its toggle button, after ControlsPanel and HealthPanel when they are on the page.
        if (document.documentElement.hasAttribute("data-cv-nosidebar"))
            return {x: 180 + 30 * ((document.querySelector(".dc-root") ? 1 : 0) + (document.querySelector(".hp-root") ? 1 : 0)), y: 4};
        const header = document.querySelector('div[class*="sidebar_"] header[class*="header_"]');
        this.observeDock(header);
        let spot = null;
        const box = header ? header.getBoundingClientRect() : null;
        if (box && box.width > 0 && box.height > 0) {
            const invite = header.querySelector('[class*="inviteButton_"]');
            const ib = invite ? invite.getBoundingClientRect() : null;
            const right = ib && ib.width > 0 ? ib.left - DOCK_GAP : box.right - DOCK_GAP;
            spot = {x: Math.round(right - DOCK_SIZE), y: Math.round(box.top + (box.height - DOCK_SIZE) / 2)};
            const known = this.state.dock;
            if (!known || known.x !== spot.x || known.y !== spot.y) { this.state.dock = spot; this.saveSoon(); }
        } else {
            const known = this.state.dock;
            spot = known && typeof known.x === "number" && typeof known.y === "number" ? known : DEFAULT_DOCK;
        }
        return {x: clamp(spot.x, 0, Math.max(0, W - DOCK_SIZE)), y: clamp(spot.y, 0, Math.max(0, H - DOCK_SIZE))};
    }

    // Watches the header and the sidebar holding it for size changes (no-op when it is the same header).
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

    // Once a second while collapsed: Discord swaps the header in and out (server vs DMs) and it can move
    // without resizing. Only touches the DOM when the spot changed.
    watchDock() {
        if (!this.root || !this.state.collapsed || document.hidden) return;
        const spot = this.dockSpot(window.innerWidth, window.innerHeight);
        if (this.root.style.left !== spot.x + "px" || this.root.style.top !== spot.y + "px") this.place();
    }

    // The hover card opens below the docked circle (above when there is no room below), centred on it and kept
    // inside the window. The offsets live in CSS variables on the root, which the re-render never rewrites, so a
    // refresh cannot move or close an open card.
    placeCard(x, y, W, H) {
        const root = this.root, card = root.querySelector(".up-card");
        if (!card) return;
        const cw = card.offsetWidth, ch = card.offsetHeight, size = root.offsetWidth || DOCK_SIZE; // 24 px in the title bar
        const above = y + size + CARD_GAP + ch > H - MARGIN && y - CARD_GAP - ch >= MARGIN;
        const left = clamp(x + size / 2 - cw / 2, MARGIN, W - cw - MARGIN);
        const top = above ? y - CARD_GAP - ch : clamp(y + size + CARD_GAP, MARGIN, H - ch - MARGIN);
        setVar(root, "--up-card-x", Math.round(left - x) + "px");
        setVar(root, "--up-card-y", Math.round(top - y) + "px");
        if (root.classList.contains("up-card-above") !== above) root.classList.toggle("up-card-above", above);
    }

    // ---- model -----------------------------------------------------------

    model(now) {
        const data = this.data;
        const generated = data ? Date.parse(data.generated_at) : NaN;
        const ageMin = isNaN(generated) ? null : Math.max(0, Math.round((now - generated) / 60000));
        const accounts = [];
        const byKey = {};
        const byName = {};
        for (const card of data ? data.cards : []) {
            if (!card || typeof card !== "object") continue;
            const name = String(card.account || card.provider || "unknown");
            const provider = card.provider || null;
            const k = (provider || "") + "|" + name;
            let account = byKey[k] || byName[name];
            if (!account) {
                account = {name, provider, limits: [], plan: null, resets: [], reportLines: [], reportOnly: false};
                accounts.push(account);
                byKey[k] = account;
                if (!byName[name]) byName[name] = account;
            }
            account.limits.push(limitInfo(card, now));
        }
        for (const account of accounts) summarise(account);

        const report = data && data.report && typeof data.report === "object" && Array.isArray(data.report.accounts) ? data.report : null;
        const reportFetched = report ? Date.parse(report.fetched_at) : NaN;
        const reportAgeMin = isNaN(reportFetched) ? null : Math.max(0, Math.round((now - reportFetched) / 60000));
        const reportStale = !!report && reportAgeMin !== null && reportAgeMin > REPORT_STALE_MIN;

        if (report) {
            for (const ra of report.accounts) {
                if (!ra || typeof ra !== "object" || !ra.account) continue;
                const name = String(ra.account);
                const provider = ra.provider || "other";
                const k = provider + "|" + name;
                let account = byKey[k] || (byName[name] && (!byName[name].provider || byName[name].provider === provider) ? byName[name] : null);
                const resets = parseReportResets(ra.resets, now);
                const lines = Array.isArray(ra.lines) ? ra.lines.filter(l => l && typeof l === "object") : [];
                if (account) {
                    if (ra.plan && !account.plan) account.plan = String(ra.plan);
                    if (resets.length) account.resets = account.resets.concat(resets);
                    if (lines.length) account.reportLines = account.reportLines.concat(lines);
                } else {
                    account = {
                        name, provider, limits: [], plan: ra.plan ? String(ra.plan) : null,
                        resets, reportLines: lines, reportOnly: true, state: "report",
                        fullLimits: [], freed: [], blocking: [], tight: null, partial: false,
                        backAt: null, partialAt: null, onCredits: false,
                    };
                    // Insert right after the last account of the same provider so By account keeps one header per provider.
                    let insertAt = -1;
                    for (let i = accounts.length - 1; i >= 0; i--) {
                        if (accounts[i].provider === provider) { insertAt = i + 1; break; }
                    }
                    if (insertAt >= 0) accounts.splice(insertAt, 0, account);
                    else accounts.push(account);
                    byKey[k] = account;
                    if (!byName[name]) byName[name] = account;
                }
            }
        }

        return {data, generated, ageMin, stale: ageMin !== null && ageMin > STALE_MIN, accounts,
            hasReport: !!report, reportFetched, reportAgeMin, reportStale};
    }

    // ---- rendering ---------------------------------------------------------

    render() {
        if (!this.root) return;
        const now = Date.now();
        const m = this.model(now);
        const next = el("div");
        if (this.state.collapsed) {
            next.appendChild(this.orb(m));
            next.appendChild(this.card(m, now));
        } else {
            next.appendChild(this.header(m));
            if (m.data) next.appendChild(this.toolbar());
            const banner = this.banner(m, now);
            if (banner) next.appendChild(banner);
            next.appendChild(this.body(m, now));
            if (m.data) next.appendChild(this.footer(m, now));
            const grip = el("div", "up-grip");
            grip.setAttribute("data-k", "grip");
            grip.title = "Drag to resize. Double-click to reset size.";
            next.appendChild(grip);
        }
        morphChildren(this.root, next);
        this.root.classList.toggle("up-collapsed", !!this.state.collapsed);
        this.root.classList.toggle("up-attached", !this.state.collapsed && this.state.mode === "attached");
        this.root.classList.toggle("up-stale", m.stale);
        const grip = this.root.querySelector(".up-grip");
        if (grip && !grip.upBound) {
            grip.upBound = true;
            grip.addEventListener("dblclick", () => { this.state.w = null; this.state.h = null; this.save(); this.place(); });
        }
        this.place();
    }

    // Ready / limited / blocked chips, used by the header and by the collapsed circle's hover card.
    summaryChips(m) {
        const chips = el("span", "up-summary");
        if (!m.data) chips.appendChild(el("span", "up-chip up-grey", this.error === "invalid" ? "bad file" : "no data"));
        else {
            const groups = {ready: [], limited: [], blocked: []};
            for (const a of m.accounts) if (groups[a.state]) groups[a.state].push(a.name);
            const chip = (list, cls, word) => {
                if (!list.length) return;
                const node = el("span", "up-chip " + cls);
                node.appendChild(el("span", "up-shape " + cls));
                node.appendChild(el("span", "up-chip-n", list.length));
                node.appendChild(document.createTextNode(" " + word));
                node.title = word[0].toUpperCase() + word.slice(1) + ": " + list.join(", ");
                chips.appendChild(node);
            };
            chip(groups.ready, "up-green", "ready");
            chip(groups.limited, "up-amber", "limited");
            chip(groups.blocked, "up-red", "blocked");
        }
        return chips;
    }

    // Worst account state for the collapsed circle: blocked > limited > ready; stale or no data = grey.
    orbState(m) {
        const counts = {ready: 0, limited: 0, blocked: 0};
        for (const a of m.accounts) if (a.state in counts) counts[a.state]++;
        let state, words;
        if (!m.data) {
            state = "none";
            words = this.error === "invalid" ? "usage.json is not valid JSON" : "no data yet";
        } else {
            words = ["ready", "limited", "blocked"].filter(k => counts[k]).map(k => counts[k] + " " + k).join(", ") || "no accounts with data";
            // red only when nothing is ready to use; some accounts limited or blocked is amber
            state = m.stale ? "stale" : (counts.blocked && !counts.ready) ? "blocked" : (counts.blocked || counts.limited) ? "limited" : counts.ready ? "ready" : "none";
        }
        let label = "Usage: " + words + ".";
        if (m.stale) label += " Data is " + duration(m.ageMin) + " old.";
        if (m.data && this.error) label += " " + (this.error === "missing" ? "usage.json could not be read" : "usage.json is not valid JSON") + "; showing the last good data.";
        return {state, label: label + " Expand panel",
            ring: {ready: "green", limited: "amber", blocked: "red"}[state] || "grey",
            badge: {limited: "amber", blocked: "red", none: "grey", stale: "stale"}[state] || null};
    }

    // Collapsed view: one round button with the panel's icon. The ring colour and a shape badge on its
    // edge give the worst state. (Mute moved to ControlsPanel in 1.9.0.)
    orb(m) {
        const s = this.orbState(m);
        const orb = keyed("button", "up-orb up-orb-" + s.ring, "orb");
        orb.setAttribute("type", "button");
        orb.setAttribute("data-act", "collapse");
        orb.setAttribute("data-state", s.state);
        orb.setAttribute("aria-expanded", "false");
        orb.setAttribute("aria-label", s.label);
        orb.appendChild(icon("logo"));
        if (s.badge) {
            const badge = keyed("span", "up-orb-badge up-orb-badge-" + s.badge, "badge");
            if (s.badge === "stale") badge.appendChild(icon("clock"));
            orb.appendChild(badge);
        }
        return orb;
    }

    // Hover / focus card below the docked circle: the summary the collapsed pill used to show. It never takes
    // the pointer (pointer-events: none), so it cannot block a click or a drag.
    card(m, now) {
        const card = keyed("div", "up-card", "card");
        card.setAttribute("aria-hidden", "true"); // the circle's aria-label carries the same summary
        const head = el("div", "up-card-head");
        const title = el("span", "up-title");
        title.appendChild(icon("logo"));
        title.appendChild(el("span", null, "Usage"));
        head.appendChild(title);
        head.appendChild(this.summaryChips(m));
        card.appendChild(head);
        card.appendChild(this.mini(m, now));
        return card;
    }

    header(m) {
        const header = keyed("div", "up-header", "hdr");
        header.setAttribute("tabindex", "0");
        header.title = "Drag to move · double-click to collapse · arrow keys move when focused";
        const title = el("span", "up-title");
        const logo = title.appendChild(icon("logo"));
        title.appendChild(el("span", null, "Usage"));
        header.appendChild(title);
        header.appendChild(this.summaryChips(m));
        if (m.data && m.stale) {
            const stale = el("span", "up-chip up-stale-chip");
            stale.appendChild(icon("clock"));
            stale.appendChild(el("span", "up-sr", "stale")); // the banner and footer say it in words; the chip stays compact
            stale.title = "usage.json was generated " + duration(m.ageMin) + " ago (" + clock(m.generated) + "). Numbers may be out of date.";
            title.replaceChild(stale, logo); // takes the logo's place so the header keeps to one line
        }
        const attached = this.state.mode === "attached";
        if (attached) {
            const colBtn = el("button", "up-mode dk-col-btn");
            const sp = icon("split"); sp.classList.add("dk-ico-split");
            const st = icon("stack"); st.classList.add("dk-ico-stack");
            colBtn.appendChild(sp);
            colBtn.appendChild(st);
            colBtn.setAttribute("type", "button");
            colBtn.setAttribute("data-act", "col");
            colBtn.setAttribute("aria-label", "Dock beside");
            colBtn.title = "Dock beside";
            header.appendChild(colBtn);
        }
        const modeBtn = el("button", "up-mode" + (attached ? " up-mode-on" : ""));
        modeBtn.appendChild(icon(attached ? "float" : "dock"));
        modeBtn.setAttribute("type", "button");
        modeBtn.setAttribute("data-act", "mode");
        modeBtn.setAttribute("aria-pressed", String(attached));
        modeBtn.setAttribute("aria-label", attached ? "Float" : "Attach to the right side");
        modeBtn.title = attached ? "Float" : "Attach to the right side";
        header.appendChild(modeBtn);
        const toggle = el("button", "up-toggle");
        toggle.appendChild(icon("chevron"));
        toggle.setAttribute("aria-label", this.state.collapsed ? "Expand panel" : "Collapse panel");
        toggle.setAttribute("type", "button");
        toggle.setAttribute("data-act", "collapse");
        toggle.setAttribute("aria-expanded", String(!this.state.collapsed));
        toggle.title = this.state.collapsed ? "Expand (shows every limit)" : "Collapse (Esc)";
        header.appendChild(toggle);
        return header;
    }

    // Collapsed view: which accounts are usable, and when the blocked ones come back.
    mini(m, now) {
        const box = keyed("div", "up-mini", "mini");
        if (!m.data) {
            box.appendChild(el("div", "up-mini-line up-muted", this.error === "invalid" ? "usage.json is not valid JSON" : "Waiting for usage.json"));
            return box;
        }
        const ready = m.accounts.filter(a => a.state === "ready");
        const line = el("div", "up-mini-line");
        line.appendChild(el("span", "up-mini-label", "Ready"));
        line.appendChild(el("span", ready.length ? "up-mini-names" : "up-mini-names up-red-text",
            ready.length ? ready.map(a => a.name).join(", ") : "none right now"));
        box.appendChild(line);
        const blocked = m.accounts.filter(a => a.state === "blocked").sort(byBack);
        blocked.slice(0, 4).forEach((a, i) => {
            const row = el("div", "up-mini-line");
            row.appendChild(el("span", "up-mini-label up-red-text", i ? "" : "Back"));
            row.appendChild(el("span", "up-mini-names", a.name));
            const when = el("span", "up-mini-when", a.backAt ? "in " + until(a.backAt, now) : "unknown");
            if (a.backAt) when.appendChild(el("span", "up-muted", " · " + whenText(a.backAt, now)));
            row.appendChild(when);
            row.title = a.name + ": " + a.blocking.map(l => l.window + " " + l.shown + "%").join(", ") +
                (a.backAt ? "\nUsable again " + longTime(a.backAt) : "");
            box.appendChild(row);
        });
        if (blocked.length > 4) box.appendChild(el("div", "up-mini-line up-muted", "+" + (blocked.length - 4) + " more blocked"));
        if (m.stale) box.appendChild(el("div", "up-mini-line up-warn-text", "Data is " + duration(m.ageMin) + " old"));
        return box;
    }

    toolbar() {
        const bar = keyed("div", "up-toolbar", "bar");
        const seg = el("div", "up-seg");
        seg.setAttribute("role", "group");
        seg.setAttribute("aria-label", "View");
        for (const [view, label, tip] of [["status", "By status", "Accounts grouped into ready / limited / blocked, most useful first"],
            ["accounts", "By account", "Every limit, grouped by provider and account"]]) {
            const button = el("button", "up-seg-btn" + (this.state.view === view ? " up-on" : ""), label);
            button.setAttribute("type", "button");
            button.setAttribute("data-act", "view");
            button.setAttribute("data-view", view);
            button.setAttribute("aria-pressed", String(this.state.view === view));
            button.title = tip;
            seg.appendChild(button);
        }
        bar.appendChild(seg);
        return bar;
    }

    banner(m, now) {
        let text = null, cls = "up-banner";
        if (this.error && m.data) {
            text = (this.error === "missing" ? "usage.json could not be read" : "usage.json is not valid JSON") +
                "; showing the last good data from " + clock(m.generated) + ".";
            cls += " up-banner-bad";
        } else if (m.stale) {
            text = "Data is " + duration(m.ageMin) + " old (generated " + whenText(m.generated, now) + "). The exporter may have stopped; numbers may be out of date.";
            cls += " up-banner-warn";
        }
        if (!text) return null;
        const node = keyed("div", cls, "banner");
        node.setAttribute("role", "status");
        node.appendChild(icon(cls.includes("bad") ? "error" : "clock"));
        node.appendChild(el("span", "up-banner-text", text));
        return node;
    }

    body(m, now) {
        const body = keyed("div", "up-body", "body");
        if (!m.data) {
            const empty = el("div", "up-empty");
            empty.appendChild(el("div", "up-empty-title", this.error === "invalid" ? "usage.json is not valid JSON" : "Waiting for usage.json"));
            empty.appendChild(el("div", "up-muted", "Expected at:"));
            empty.appendChild(el("div", "up-path", this.dataFile));
            empty.appendChild(el("div", "up-muted", "Checked every 30 s."));
            body.appendChild(empty);
            return body;
        }
        if (!m.accounts.length) { body.appendChild(el("div", "up-empty", "usage.json has no cards.")); return body; }
        if (this.state.view === "accounts") this.accountsView(body, m, now);
        else this.statusView(body, m, now);
        return body;
    }

    statusView(body, m, now) {
        const sections = [
            ["ready", "Ready", "All limits below " + HIGH + "%", a => a.tight ? a.tight.shown : -1, 1],
            ["limited", "Limited", "A model-specific limit is full, the account is running on credits, or a limit is at " + HIGH + "%+", a => a.partial ? -1000 : -a.tight.shown, 1],
            ["blocked", "Blocked", "A main limit is full; shown with when it comes back", null, 1],
            ["report", "API & balances", "Accounts reported without live rate-limit cards (API keys, balances)", null, 1],
            ["none", "No data", "Accounts the exporter has no numbers for", null, 0],
        ];
        for (const [state, label, tip, sortKey] of sections) {
            let list = m.accounts.filter(a => a.state === state);
            if (!list.length) continue;
            if (state === "blocked") list = list.slice().sort(byBack);
            else if (state === "limited") list = list.slice().sort((a, b) => (a.partial && b.partial) ? (a.partialAt || Infinity) - (b.partialAt || Infinity) : sortKey(a) - sortKey(b));
            else if (sortKey) list = list.slice().sort((a, b) => sortKey(a) - sortKey(b));
            const key = "sec:" + state;
            const folded = this.folded(key);
            const head = foldButton("div", "up-section up-sec-" + state, key, folded);
            head.title = tip + (folded ? " (click to show)" : " (click to hide)");
            const caret = el("span", "up-caret");
            caret.appendChild(icon("caret"));
            head.appendChild(caret);
            head.appendChild(el("span", "up-sec-label", label));
            head.appendChild(el("span", "up-count", String(list.length)));
            head.appendChild(el("span", "up-rule"));
            body.appendChild(head);
            if (folded) continue;
            for (const a of list) body.appendChild(this.statusRow(a, now));
        }
    }

    statusRow(a, now) {
        const key = "s:" + a.name;
        const folded = this.folded(key);
        const wrap = keyed("div", "up-account up-account-s" + (folded ? "" : " up-open"), key);
        const line = foldButton("div", "up-srow", key, folded);
        line.appendChild(el("span", "up-dot " + stateClass(a.state)));
        line.appendChild(el("span", "up-name", a.name));
        if (a.plan) {
            const plan = el("span", "up-plan", a.plan);
            plan.title = a.plan;
            line.appendChild(plan);
        }
        let detail = "", right = "", tip = a.name + (a.plan ? " (" + a.plan + ")" : "");
        if (a.state === "report") {
            detail = reportSummary(a);
            if (a.reportLines.length) tip += "\n" + a.reportLines.map(l => l.text || "").filter(Boolean).join("\n");
        } else if (a.state === "blocked") {
            detail = a.blocking.map(l => l.label).join(", ") + " full";
            right = a.backAt ? "back " + until(a.backAt, now) : "back ?";
            tip += "\nFull: " + a.blocking.map(l => l.window).join(", ") + (a.backAt ? "\nUsable again " + longTime(a.backAt) : "\nReset time unknown");
        } else if (a.state === "limited" && a.partial) {
            detail = a.fullLimits.map(l => l.label).join(", ") + " full" + (a.onCredits ? " · on credits" : "");
            right = a.partialAt ? "back " + until(a.partialAt, now) : "";
            tip += "\nFull: " + a.fullLimits.map(l => l.window).join(", ") + (a.onCredits ? " (still usable: running on credits, " + fmtCredits(Math.max(...a.limits.map(l => l.credits || 0))) + " left)" : " (other models still usable)") + (a.partialAt ? "\nFrees " + longTime(a.partialAt) : "");
        } else if (a.state === "limited" || a.state === "ready") {
            detail = a.tight.label + " " + a.tight.shown + "%";
            right = a.tight.resetAt ? "resets " + until(a.tight.resetAt, now) : "";
            tip += "\nTightest limit: " + a.tight.window + " at " + a.tight.shown + "%" + (a.tight.resetAt ? ", resets " + longTime(a.tight.resetAt) : "");
            if (a.freed.length) { detail = a.freed[0].label + " just reset"; right = ""; tip += "\n" + a.freed.map(l => l.window).join(", ") + " passed its reset time; waiting for fresh data"; }
        } else {
            const reason = a.limits.map(l => l.reason).find(Boolean);
            detail = reason || "no data";
        }
        line.appendChild(a.state === "report"
            ? el("span", "up-detail up-detail-report", detail)
            : split("up-detail", detail, /^(.*) (\d+%|full(?: · on credits)?|just reset)$/));
        if (a.state !== "report") line.appendChild(split("up-right" + (a.state === "blocked" ? " up-right-back" : ""), right, /^(back|resets) (.+)$/));
        line.title = tip + "\nClick to " + (folded ? "show" : "hide") + (a.reportOnly ? " details" : " every limit");
        wrap.appendChild(line);
        const activeResets = (a.resets || []).filter(r => r.active);
        if (activeResets.length) wrap.appendChild(resetsStrip(activeResets, now));
        if (!folded) {
            for (const limit of a.limits) appendLimit(wrap, a, limit, now);
            appendReportExtras(wrap, a, now);
        }
        return wrap;
    }

    accountsView(body, m, now) {
        let provider = null;
        for (const a of m.accounts) {
            if (a.provider !== provider) {
                provider = a.provider;
                const head = keyed("div", "up-provider", "p:" + provider);
                head.appendChild(el("span", null, PROVIDERS[provider] || provider || "Other"));
                head.appendChild(el("span", "up-rule"));
                body.appendChild(head);
            }
            const key = "a:" + a.name;
            const defFolded = a.reportOnly ? true : undefined;
            const folded = this.folded(key, defFolded);
            const wrap = keyed("div", "up-account" + (folded ? "" : " up-open"), key);
            const name = foldButton("div", "up-account-name", key, folded, defFolded);
            name.appendChild(el("span", "up-dot " + stateClass(a.state)));
            name.appendChild(el("span", "up-name", a.name));
            if (a.plan) {
                const plan = el("span", "up-plan", a.plan);
                plan.title = a.plan;
                name.appendChild(plan);
            }
            let right = "";
            if (a.reportOnly) right = folded ? reportSummary(a) : "";
            else if (a.state === "blocked") right = a.backAt ? "back " + until(a.backAt, now) : "blocked";
            else if (folded && a.tight) right = "max " + a.tight.shown + "%";
            const activeResets = (a.resets || []).filter(r => r.active);
            const inlinePill = activeResets.length === 1 && !right;
            if (inlinePill) name.appendChild(resetPill(activeResets[0], now, true));
            else name.appendChild(el("span", "up-account-worst" + (a.state === "blocked" ? " up-red-text" : ""), right));
            name.title = (a.plan ? a.name + " (" + a.plan + ")\n" : "") + "Click to " + (folded ? "show" : "hide") + (a.reportOnly ? " details" : " limits");
            wrap.appendChild(name);
            if (activeResets.length && !inlinePill) wrap.appendChild(resetsStrip(activeResets, now));
            if (!folded) {
                for (const limit of a.limits) appendLimit(wrap, a, limit, now);
                appendReportExtras(wrap, a, now);
            }
            body.appendChild(wrap);
        }
    }

    footer(m, now) {
        const foot = keyed("div", "up-footer" + (m.stale ? " up-warn-text" : ""), "foot");
        const text = el("span", "up-updated", "Updated " + (m.ageMin === null ? "at unknown time" : m.ageMin < 1 ? "just now" : duration(m.ageMin) + " ago"));
        if (!isNaN(m.generated)) text.title = "usage.json generated " + longTime(m.generated);
        if (m.reportStale) {
            const mark = el("span", "up-report-stale", " · as of " + whenText(m.reportFetched, now));
            mark.title = "Usage report fetched " + longTime(m.reportFetched) + " (" + duration(m.reportAgeMin) + " ago)";
            text.appendChild(mark);
        }
        foot.appendChild(text);
        const button = el("button", "up-refresh");
        button.appendChild(icon("refresh"));
        button.setAttribute("type", "button");
        button.setAttribute("data-act", "refresh");
        button.setAttribute("aria-label", "Fetch the newest CCDM usage result now");
        button.title = "Fetch the newest CCDM usage result now (otherwise copied every 2 min)";
        foot.appendChild(button);
        return foot;
    }
};

const PROVIDERS = {claude: "Claude", codex: "Codex", antigravity: "Antigravity"};

// ---- data helpers ----------------------------------------------------------

function limitInfo(card, now) {
    const name = String(card.window || "limit");
    const {label, tagged} = shortLabel(name);
    const usable = !!card.available && typeof card.used_percent === "number" && isFinite(card.used_percent);
    const pct = usable ? clamp(card.used_percent, 0, 100) : null;
    const time = Date.parse(card.resets_at);
    const valid = !isNaN(time) && time > 86400000; // 1970 epoch = window not started / unknown
    const passed = valid && time <= now;
    return {
        window: name, label, tagged, usable, pct, reason: card.reason || null,
        shown: pct === null ? null : pct >= 100 ? 100 : Math.min(99, Math.round(pct)), // never show "100%" for a limit that is not full
        resetAt: valid && !passed ? time : null,
        resetPassed: passed ? time : null,
        resetUnknown: !valid,
        full: usable && pct >= 100 && !passed,
        freed: usable && pct >= 100 && passed,
        high: usable && pct >= HIGH && pct < 100 && !passed,
        credits: typeof card.credits_balance === "number" ? card.credits_balance : null,
        creditsUsed: card.credits_used && typeof card.credits_used === "object" ? card.credits_used : null,
        history: Array.isArray(card.history) ? card.history.filter(v => typeof v === "number" && isFinite(v)) : [],
    };
}

// Classifies an account. Limits with a model tag such as "(Gemini Models)" or "(Sonnet)" only block that
// model; a full untagged limit (or every limit full) blocks the whole account.
function summarise(a) {
    const usable = a.limits.filter(l => l.usable);
    a.fullLimits = usable.filter(l => l.full);
    a.freed = usable.filter(l => l.freed);
    let blocking = a.fullLimits.filter(l => !l.tagged);
    if (!blocking.length && a.fullLimits.length && a.fullLimits.length === usable.length) blocking = a.fullLimits;
    // A full limit on an account that still has credits is not a block: it keeps working, paid from credits.
    a.onCredits = blocking.length > 0 && a.limits.some(l => l.credits > 0);
    if (a.onCredits) blocking = [];
    a.blocking = blocking;
    const live = usable.filter(l => !l.freed);
    a.tight = live.length ? live.reduce((best, l) => l.pct > best.pct ? l : best) : (usable[0] || null);
    if (!usable.length) a.state = "none";
    else if (blocking.length) a.state = "blocked";
    else if (a.fullLimits.length || usable.some(l => l.high)) a.state = "limited";
    else a.state = "ready";
    a.partial = a.state === "limited" && a.fullLimits.length > 0;
    a.backAt = blocking.length && blocking.every(l => l.resetAt) ? Math.max(...blocking.map(l => l.resetAt)) : null;
    a.partialAt = a.partial && a.fullLimits.some(l => l.resetAt) ? Math.min(...a.fullLimits.filter(l => l.resetAt).map(l => l.resetAt)) : null;
}

function byBack(a, b) { return (a.backAt || Infinity) - (b.backAt || Infinity); }

// "5-hour (Gemini Models)" -> "5h Gemini", "weekly (Claude and GPT models)" -> "7d Claude/GPT", "7-day (Sonnet)" -> "7d Sonnet".
function shortLabel(name) {
    const match = /^(.*?)\s*\((.+)\)\s*$/.exec(name);
    let period = (match ? match[1] : name).trim();
    let tag = match ? match[2].replace(/\s*\bmodels?\b/ig, "").replace(/\s+and\s+/ig, "/").trim() : "";
    let unit;
    if ((unit = /^(\d+)[- ]?(hour|hr|h)s?$/i.exec(period))) period = unit[1] + "h";
    else if ((unit = /^(\d+)[- ]?(day|d)s?$/i.exec(period))) period = unit[1] + "d";
    else if (/^weekly$/i.test(period)) period = "7d";
    else if (/^daily$/i.test(period)) period = "1d";
    else if (/^monthly$/i.test(period)) period = "30d";
    return {label: tag ? period + " " + tag : period, tagged: !!tag};
}

function stateClass(state) {
    return {ready: "up-green", limited: "up-amber", blocked: "up-red", report: "up-report"}[state] || "up-grey";
}

function level(limit) {
    if (!limit.usable) return "up-grey";
    if (limit.freed) return "up-freed";
    if (limit.full) return "up-red";
    if (limit.high) return "up-amber";
    return "up-green";
}

function parseReportResets(rawResets, now) {
    if (!Array.isArray(rawResets)) return [];
    const out = [];
    for (const r of rawResets) {
        if (!r || typeof r !== "object" || typeof r.count !== "number" || !isFinite(r.count)) continue;
        const count = Math.max(0, Math.round(r.count));
        const kind = String(r.kind || "reset");
        const useWithin = r.use_within ? String(r.use_within) : null;
        const parsed = r.deadline_at ? Date.parse(r.deadline_at) : NaN;
        const deadlineAt = !isNaN(parsed) && parsed > 86400000 ? parsed : null;
        const expired = deadlineAt !== null && deadlineAt <= now;
        out.push({count, kind, useWithin, deadlineAt, expired, active: count > 0 && !expired});
    }
    return out;
}

function compactUntil(time, now) {
    const minutes = Math.round((time - now) / 60000);
    if (minutes < 1) return "<1m";
    const days = Math.floor(minutes / 1440);
    if (days >= 1) return days + "d";
    const hours = Math.floor(minutes / 60);
    if (hours >= 1) return hours + "h";
    return minutes + "m";
}

function resetLabel(r) {
    const word = r.count === 1 ? "reset" : "resets";
    if (r.kind === "general") return r.count + " " + word;
    if (r.kind === "full") return r.count + " full " + word;
    return r.count + " " + r.kind + " " + word;
}

function resetPill(r, now, inline) {
    const pill = keyed("span", "up-reset-pill" + (inline ? " up-reset-inline" : ""), "rp:" + r.kind + ":" + r.count);
    const base = resetLabel(r);
    const within = r.deadlineAt ? compactUntil(r.deadlineAt, now) : r.useWithin;
    pill.textContent = within ? base + " · " + within : base;
    const tip = [base + " available"];
    if (r.deadlineAt) tip.push("Use within " + until(r.deadlineAt, now) + " (by " + longTime(r.deadlineAt) + ")");
    else if (r.useWithin) tip.push("Use within " + r.useWithin);
    pill.title = tip.join("\n");
    return pill;
}

function resetsStrip(resets, now) {
    const strip = keyed("div", "up-resets-strip", "rstrip");
    for (const r of resets) strip.appendChild(resetPill(r, now, false));
    return strip;
}

function reportSummary(a) {
    const lines = a.reportLines || [];
    const bal = lines.find(l => l.kind === "balance" && typeof l.used_percent === "number");
    if (bal) {
        const amt = bal.detail ? /^\s*([^\s·]+)/.exec(bal.detail) : null;
        return Math.round(bal.used_percent) + "%" + (amt ? " · " + amt[1] : " used");
    }
    const month = lines.find(l => l.kind === "kv" && /^this month$/i.test(l.label || ""));
    if (month && month.value) {
        const first = String(month.value).split(" · ")[0].trim();
        return first + " / mo";
    }
    const today = lines.find(l => l.kind === "kv" && /^today$/i.test(l.label || ""));
    if (today && today.value) return String(today.value).split(" · ")[0].trim();
    const note = lines.find(l => l.kind === "note" && l.text);
    if (note) return note.text;
    const any = lines.find(l => l.text);
    return any ? any.text : "no details";
}

function balanceLevel(pct) {
    if (pct >= 100) return "up-red";
    if (pct >= HIGH) return "up-amber";
    return "up-green";
}

function balanceRow(account, line, idx) {
    const row = keyed("div", "up-row up-balance-row", "rb:" + idx);
    const pct = clamp(Number(line.used_percent) || 0, 0, 100);
    const shown = pct >= 100 ? 100 : Math.min(99, Math.round(pct));
    row.appendChild(el("span", "up-window", line.label || "Balance"));
    const bar = el("span", "up-bar");
    const fill = el("span", "up-fill " + balanceLevel(pct));
    fill.style.width = pct + "%";
    bar.appendChild(fill);
    row.appendChild(bar);
    const p = el("span", "up-pct", shown);
    p.appendChild(el("span", "up-pct-sign", "%"));
    row.appendChild(p);
    let rightText = "";
    if (line.kind === "limit") rightText = line.resets_in || "–";
    else if (line.detail) {
        const m = /^(\S+)\s+of\s+(\S+)/i.exec(line.detail);
        rightText = m ? m[1] + "/" + m[2] : line.detail;
    } else if (typeof line.left_percent === "number") rightText = Math.round(line.left_percent) + "% left";
    row.appendChild(el("span", "up-balance-detail", rightText));
    row.title = account.name + " · " + (line.text || (line.label + ": " + shown + "%"));
    return row;
}

function appendReportExtras(wrap, account, now) {
    const resets = account.resets || [];
    const hasActive = resets.some(r => r.active);
    const hasZero = !hasActive && resets.some(r => r.count === 0);
    if (hasZero) {
        const row = keyed("div", "up-extra-row up-extra-muted", "rz:0");
        row.appendChild(el("span", "up-extra-label", "Resets"));
        row.appendChild(el("span", "up-extra-val", "0 available"));
        row.title = account.name + " · Resets: 0 available";
        wrap.appendChild(row);
    }
    const lines = account.reportLines || [];
    lines.forEach((line, idx) => {
        if (!line || typeof line !== "object") return;
        const kind = line.kind || "text";
        if ((kind === "balance" || kind === "limit") && typeof line.used_percent === "number" && isFinite(line.used_percent)) {
            wrap.appendChild(balanceRow(account, line, idx));
            return;
        }
        if (kind === "note") {
            const row = keyed("div", "up-extra-row up-extra-note", "rn:" + idx);
            row.textContent = line.text || "";
            row.title = account.name + " · " + (line.text || "");
            wrap.appendChild(row);
            return;
        }
        if (kind === "kv" || kind === "extra_usage" || kind === "credits") {
            const row = keyed("div", "up-extra-row" + (kind === "extra_usage" ? " up-extra-em" : ""), "rk:" + idx);
            row.appendChild(el("span", "up-extra-label", line.label || ""));
            row.appendChild(el("span", "up-extra-val", line.value || ""));
            row.title = account.name + " · " + (line.text || ((line.label || "") + ": " + (line.value || "")));
            wrap.appendChild(row);
            return;
        }
        const txt = line.text || line.value || "";
        if (!txt) return;
        const row = keyed("div", "up-extra-row up-extra-plain", "rt:" + idx);
        row.textContent = txt;
        row.title = account.name + " · " + txt;
        wrap.appendChild(row);
    });
}

// ---- row builders -------------------------------------------------------------

// A limit row, followed by a credits row when the account carries a credit balance (Codex).
function appendLimit(wrap, account, limit, now) {
    wrap.appendChild(limitRow(account, limit, now));
    if (limit.credits !== null) wrap.appendChild(creditsRow(account, limit));
}

function fmtCredits(value) { return Math.round(value).toLocaleString("en-US"); }

function creditsRow(account, limit) {
    const row = keyed("div", "up-row up-credits", "c:" + limit.window);
    row.appendChild(el("span", "up-window", "Credits"));
    const text = el("span", "up-credit-text");
    const left = el("span", "up-credit-left", fmtCredits(limit.credits));
    text.appendChild(left);
    text.appendChild(el("span", null, " left"));
    const tip = [account.name + " · credits", "Balance: " + fmtCredits(limit.credits) + (limit.full ? " (limit is full, so usage is drawing on credits)" : "")];
    const used = limit.creditsUsed || {};
    for (const [key, label] of [["24h", "24h"], ["7d", "7d"]]) {
        const value = used[key];
        if (typeof value !== "number" || !isFinite(value)) { tip.push("Used in last " + label + ": not enough history"); continue; }
        text.appendChild(el("span", "up-credit-sep", " · "));
        text.appendChild(el("span", "up-credit-used", fmtCredits(value)));
        text.appendChild(el("span", null, " in " + label));
        tip.push("Used in last " + label + ": " + fmtCredits(value));
    }
    row.appendChild(text);
    row.title = tip.join("\n");
    return row;
}

function limitRow(account, limit, now) {
    const row = keyed("div", "up-row", "l:" + limit.window);
    row.appendChild(el("span", "up-window", limit.label));
    const tip = [account.name + " · " + limit.window];
    if (!limit.usable) {
        row.appendChild(el("span", "up-none", limit.reason || "no data"));
        row.title = tip.concat(limit.reason || "No usage numbers for this limit").join("\n");
        return row;
    }
    const bar = el("span", "up-bar");
    const fill = el("span", "up-fill " + level(limit));
    fill.style.width = limit.pct + "%";
    bar.appendChild(fill);
    row.appendChild(bar);
    const pct = el("span", "up-pct" + (limit.freed ? " up-muted" : ""), limit.shown);
    pct.appendChild(el("span", "up-pct-sign", "%"));
    row.appendChild(pct);
    row.appendChild(spark(limit.history, level(limit)));
    const reset = el("span", "up-reset");
    if (limit.resetAt) {
        reset.textContent = until(limit.resetAt, now);
        tip.push(limit.shown + "% used, " + (100 - limit.shown) + "% left", "Resets " + longTime(limit.resetAt) + " (in " + until(limit.resetAt, now) + ")");
    } else if (limit.resetPassed) {
        reset.textContent = "reset";
        reset.classList.add("up-freed-text");
        tip.push(limit.shown + "% used when last measured", "Reset time " + longTime(limit.resetPassed) + " has passed; waiting for fresh data");
    } else {
        reset.textContent = "–";
        tip.push(limit.shown + "% used", limit.pct === 0 ? "Window not started: it begins on first use" : "Reset time unknown");
    }
    row.appendChild(reset);
    if (limit.credits !== null) tip.push("Credits left: " + Math.round(limit.credits).toLocaleString());
    row.title = tip.join("\n");
    return row;
}

// 24-hour trend: soft area under the line, a dotted 100% cap, a faint 80% line, and a dot coloured
// like the bar at the latest value. The viewBox matches the CSS size (44x16) so the dot stays round.
function spark(values, lvl) {
    const svg = svgEl("svg", {class: "up-spark", viewBox: "0 0 44 16", preserveAspectRatio: "none"});
    const y = v => (14.5 - clamp(v, 0, 100) * 0.125).toFixed(2); // 0% -> 14.5, 100% -> 2
    svg.appendChild(svgEl("line", {class: "up-spark-cap", x1: 0, x2: 44, y1: 2, y2: 2}));
    svg.appendChild(svgEl("line", {class: "up-spark-high", x1: 0, x2: 44, y1: y(HIGH), y2: y(HIGH)}));
    const title = svgEl("title");
    if (values.length > 1) {
        const step = 42 / (values.length - 1); // leave room on the right for the end dot
        const pts = values.map((v, i) => (1 + i * step).toFixed(2) + "," + y(v));
        svg.appendChild(svgEl("polygon", {class: "up-spark-area", points: "1,16 " + pts.join(" ") + " 43,16"}));
        svg.appendChild(svgEl("polyline", {class: "up-spark-line", points: pts.join(" ")}));
        svg.appendChild(svgEl("circle", {class: "up-spark-end " + lvl, cx: 43, cy: y(values[values.length - 1]), r: 1.7}));
        let resets = 0;
        for (let i = 1; i < values.length; i++) if (values[i - 1] - values[i] >= 20) resets++;
        const hours = Math.round(values.length / 2);
        title.textContent = "Usage over the last " + hours + " h (one point per 30 min; bottom 0%, dotted top line 100%, faint line " + HIGH + "%).\n" +
            "Now " + Math.round(values[values.length - 1]) + "%, peak " + Math.round(Math.max(...values)) + "%." +
            (resets ? "\nSudden drops are resets (" + resets + " in this period)." : "");
    } else {
        svg.classList.add("up-spark-empty");
        svg.appendChild(svgEl("line", {class: "up-spark-none", x1: 1, x2: 43, y1: 14.5, y2: 14.5}));
        title.textContent = "No usage history yet for this limit.";
    }
    svg.appendChild(title);
    return svg;
}

const ICONS = {
    logo: [["rect", {x: 1.5, y: 8, width: 2.6, height: 4.5, rx: 1}], ["rect", {x: 5.7, y: 5, width: 2.6, height: 7.5, rx: 1}], ["rect", {x: 9.9, y: 1.5, width: 2.6, height: 11, rx: 1}]],
    chevron: [["path", {d: "M3.5 8.75 7 5.25l3.5 3.5"}]],
    caret: [["path", {d: "M5.25 3.5 8.75 7l-3.5 3.5"}]],
    refresh: [["path", {d: "M11.6 7.6A4.6 4.6 0 1 1 10.3 3.4"}], ["path", {d: "M11 1.4v2.8H8.2"}]],
    clock: [["circle", {cx: 7, cy: 7, r: 5.3}], ["path", {d: "M7 4.2V7l1.9 1.3"}]],
    error: [["path", {d: "M7 1.6 12.8 12H1.2Z"}], ["path", {d: "M7 5.6v2.6"}], ["path", {d: "M7 10.1v.1"}]],
    dock: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M8.8 2.3v9.4"}], ["path", {d: "M4.2 7h2.8"}], ["path", {d: "M5.8 5.6 7.2 7 5.8 8.4"}]],
    float: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M8.8 2.3v9.4"}], ["path", {d: "M7.2 7H4.4"}], ["path", {d: "M5.8 5.6 4.4 7l1.4 1.4"}]],
    split: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M7 2.3v9.4"}]],
    stack: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M1.8 8.4h10.4"}]],
};

// Small decorative inline icon (14x14, stroked with currentColor).
function icon(name) {
    const svg = svgEl("svg", {class: "up-icon up-icon-" + name, viewBox: "0 0 14 14", "aria-hidden": "true", focusable: "false"});
    for (const [tag, attrs] of ICONS[name]) svg.appendChild(svgEl(tag, attrs));
    return svg;
}

function svgEl(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const name in attrs || {}) node.setAttribute(name, String(attrs[name]));
    return node;
}

// "7d Sonnet 3%" -> "7d Sonnet " + <b>3%</b>, so the value can stand out from its label. Text is unchanged.
function split(className, text, pattern) {
    const node = el("span", className);
    const match = pattern.exec(text);
    if (!match) { node.textContent = text; return node; }
    node.appendChild(document.createTextNode(match[1] + " "));
    node.appendChild(el("span", "up-v", match[2]));
    return node;
}

// ---- DOM helpers ----------------------------------------------------------------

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

function foldButton(tag, className, key, folded, defFolded) {
    const node = el(tag, className);
    node.setAttribute("role", "button");
    node.setAttribute("tabindex", "0");
    node.setAttribute("data-act", "fold");
    node.setAttribute("data-fold", key);
    if (defFolded) node.setAttribute("data-fold-def", "1");
    node.setAttribute("aria-expanded", String(!folded));
    return node;
}

// Updates `live` in place to match `next`, reusing existing nodes so scroll position,
// hover, focus and open tooltips survive the 30-second refresh.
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

// ---- time and number helpers --------------------------------------------------------

function clamp(value, low, high) { return Math.max(low, Math.min(high, value)); }

// Sets a CSS variable only when it changes, so an unchanged re-render writes nothing to the DOM.
function setVar(node, name, value) { if (node.style.getPropertyValue(name) !== value) node.style.setProperty(name, value); }

function until(time, now) {
    let minutes = Math.round((time - now) / 60000);
    if (minutes < 1) return "<1m";
    const days = Math.floor(minutes / 1440); minutes -= days * 1440;
    const hours = Math.floor(minutes / 60); minutes -= hours * 60;
    if (days) return days + "d " + hours + "h";
    if (hours) return hours + "h " + minutes + "m";
    return minutes + "m";
}

function duration(minutes) {
    if (minutes < 60) return minutes + " min";
    if (minutes < 2880) return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
    return Math.floor(minutes / 1440) + " days";
}

function clock(time) {
    if (isNaN(time)) return "unknown time";
    return new Date(time).toLocaleTimeString([], {hour: "numeric", minute: "2-digit"});
}

// Short absolute time: "18:30", "tomorrow 09:59", "Mon 12:27", "14 Dec 10:00".
function whenText(time, now) {
    const date = new Date(time), today = new Date(now);
    const dayStart = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((dayStart(date) - dayStart(today)) / 86400000);
    const hm = clock(time);
    if (days === 0) return hm;
    if (days === 1) return "tomorrow " + hm;
    if (days === -1) return "yesterday " + hm;
    if (days > 1 && days < 7) return date.toLocaleDateString([], {weekday: "short"}) + " " + hm;
    return date.toLocaleDateString([], {day: "numeric", month: "short"}) + " " + hm;
}

function longTime(time) {
    return new Date(time).toLocaleString([], {weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit"});
}

const CSS = `
/* Every rule is scoped under .up-root (most as ".up-root .x") so nothing leaks out and so the
   reset below outranks Discord's and the theme's global button / scrollbar styles. */
.up-root {
  --up-text: #ecf0f3; --up-text-2: #b3bcc5; --up-text-3: #838e99; --up-line: rgba(255, 255, 255, 0.075);
  --up-accent: var(--main-color, #2a9d8f); --up-accent-hi: color-mix(in srgb, var(--up-accent) 72%, white);
  --up-green: #3fcf8e; --up-green-t: #7fe0b3; --up-amber: #f3b23e; --up-amber-t: #f7cb7c;
  --up-red: #f2565c; --up-red-t: #f78a8e; --up-grey: #5d6670;
  position: fixed; z-index: 2147483000; width: 330px; display: flex; flex-direction: column; overflow: hidden;
  box-sizing: border-box; color: var(--up-text); user-select: none; -webkit-font-smoothing: antialiased;
  font: 12px/1.35 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-variant-numeric: tabular-nums; letter-spacing: 0; text-align: left;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.94), rgba(10, 13, 17, 0.94));
  border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 12px;
  box-shadow: 0 18px 44px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05); }
.up-root::before { content: ""; position: absolute; top: 0; left: 14px; right: 14px; height: 1px; pointer-events: none; z-index: 1;
  background: linear-gradient(90deg, transparent, rgba(69, 194, 177, 0.75) 30%, rgba(124, 104, 230, 0.5) 72%, transparent); }
.up-root *, .up-root *::before, .up-root *::after { box-sizing: border-box; }
.up-root.up-dragging { opacity: 0.9; }
.up-root button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
  font: inherit; color: inherit; -webkit-tap-highlight-color: transparent; }
.up-root [role="button"] { cursor: pointer; }
.up-root svg { display: block; flex: none; overflow: visible; }
.up-root .up-icon { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }

/* header */
.up-root .up-header { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 7px 8px 12px; cursor: grab;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015)); border-bottom: 1px solid var(--up-line); }
.up-root.up-dragging .up-header { cursor: grabbing; }
.up-root .up-title { flex: none; display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 13px; letter-spacing: 0.01em; }
.up-root .up-icon-logo { width: 13px; height: 13px; fill: var(--up-accent-hi); stroke: none; }
.up-root .up-summary { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; margin-left: auto; }
.up-root .up-chip { display: block; height: 20px; line-height: 20px; padding: 0 7px 0 6px; border-radius: 10px;
  font-size: 10.5px; font-weight: 600; white-space: nowrap; cursor: help; color: var(--up-text-2);
  background: rgba(255, 255, 255, 0.07); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1); }
.up-root .up-chip-n { font-weight: 700; }
.up-root .up-chip.up-green { color: var(--up-green-t); background: rgba(63, 207, 142, 0.12); box-shadow: inset 0 0 0 1px rgba(63, 207, 142, 0.3); }
.up-root .up-chip.up-amber { color: var(--up-amber-t); background: rgba(243, 178, 62, 0.12); box-shadow: inset 0 0 0 1px rgba(243, 178, 62, 0.32); }
.up-root .up-chip.up-red { color: var(--up-red-t); background: rgba(242, 86, 92, 0.13); box-shadow: inset 0 0 0 1px rgba(242, 86, 92, 0.34); }
.up-root .up-chip.up-stale-chip { display: flex; align-items: center; justify-content: center; width: 19px; height: 19px; padding: 0; margin: -3px 0; color: var(--up-amber-t);
  background: none; box-shadow: none; border: 1px dashed rgba(243, 178, 62, 0.7); }
.up-root .up-stale-chip .up-icon { width: 12px; height: 12px; }
.up-root .up-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.up-root.up-stale::before { background: linear-gradient(90deg, transparent, rgba(243, 178, 62, 0.8) 30%, rgba(243, 178, 62, 0.35) 72%, transparent); }

/* status shapes: ready = circle, limited = triangle, blocked = square with a bar, no data = ring.
   Shape carries the meaning as well as colour, for red-green colour-blind viewers. */
.up-root .up-dot, .up-root .up-shape { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--up-grey); }
.up-root .up-shape { display: inline-block; width: 7px; height: 7px; margin-right: 4px; vertical-align: 0; }
.up-root .up-dot.up-green, .up-root .up-shape.up-green { background: var(--up-green); }
.up-root .up-dot.up-amber, .up-root .up-shape.up-amber { width: 10px; height: 9px; margin: -1px -1px 0; border-radius: 0; background: var(--up-amber);
  clip-path: polygon(50% 0, 100% 100%, 0 100%); }
.up-root .up-shape.up-amber { width: 9px; height: 8px; margin: 0 3px 0 -1px; }
.up-root .up-dot.up-red, .up-root .up-shape.up-red { border-radius: 2px;
  background: linear-gradient(#fff, #fff) center / 60% 2px no-repeat, var(--up-red); }
.up-root .up-dot.up-grey { background: none; box-shadow: inset 0 0 0 1.5px var(--up-grey); }
.up-root .up-dot.up-report { background: none; box-shadow: inset 0 0 0 1.5px var(--up-accent-hi); }

.up-root .up-toggle, .up-root .up-mode { flex: none; width: 22px; height: 22px; border-radius: 7px; color: var(--up-text-3); }
.up-root .up-mode.up-mode-on { color: var(--up-accent-hi); }
.up-root .up-toggle .up-icon { transition: transform 160ms ease; }
.up-root.up-collapsed .up-toggle .up-icon { transform: rotate(180deg); }
.up-root.up-attached { position: relative !important; left: auto !important; top: auto !important; right: auto !important;
  width: auto !important; max-width: none !important; max-height: none !important; z-index: auto !important; }
.up-root.up-attached .up-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; max-height: none; }
.up-root.up-attached .up-grip { display: none !important; }
.up-root.dk-tab > :not(.up-header) { display: none !important; }
.up-root.dk-tab .up-header { height: 36px; padding: 0 7px 0 12px; border-bottom: 0; cursor: pointer; }
.up-root.dk-tab:hover .up-header { background: linear-gradient(180deg, rgba(255, 255, 255, 0.09), rgba(255, 255, 255, 0.035)); }
.up-root.dk-tab .up-summary { flex-wrap: nowrap; min-width: 0; overflow: hidden; }
.up-root.dk-tab .up-chip { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* toolbar + segmented view switch */
.up-root .up-toolbar { flex: none; display: flex; align-items: center; padding: 8px 10px 2px; }
.up-root .up-seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: rgba(0, 0, 0, 0.3);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.07); }
.up-root .up-seg-btn { height: 21px; padding: 0 11px; border-radius: 6px; font-size: 11.5px; font-weight: 500; color: var(--up-text-3); }
.up-root .up-seg-btn.up-on { color: #fff; font-weight: 600;
  background: linear-gradient(180deg, rgba(42, 157, 143, 0.62), rgba(42, 157, 143, 0.42));
  box-shadow: inset 0 0 0 1px rgba(69, 194, 177, 0.5), 0 1px 3px rgba(0, 0, 0, 0.45); }

/* banners */
.up-root .up-banner { flex: none; display: flex; align-items: flex-start; gap: 7px; margin: 8px 10px 0; padding: 6px 9px 7px 8px;
  border-radius: 8px; font-size: 11px; line-height: 1.4; border: 1px solid; border-left-width: 3px; }
.up-root .up-banner .up-icon { width: 13px; height: 13px; margin-top: 1px; }
.up-root .up-banner-warn { color: var(--up-amber-t); background: rgba(243, 178, 62, 0.09); border-color: rgba(243, 178, 62, 0.28) rgba(243, 178, 62, 0.28) rgba(243, 178, 62, 0.28) var(--up-amber); }
.up-root .up-banner-bad { color: var(--up-red-t); background: rgba(242, 86, 92, 0.1); border-color: rgba(242, 86, 92, 0.3) rgba(242, 86, 92, 0.3) rgba(242, 86, 92, 0.3) var(--up-red); }

/* body + scrollbar (the standard properties make Chromium ignore any global ::-webkit-scrollbar theme rules) */
.up-root .up-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 2px 6px 8px 8px;
  scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.16) transparent; }
.up-root.up-stale .up-body { opacity: 0.72; }

/* section headers (By status) and provider headers (By account) */
.up-root .up-section, .up-root .up-provider { display: flex; align-items: center; gap: 6px; margin: 10px 0 3px; padding: 2px 4px; border-radius: 5px;
  font-size: 10px; font-weight: 700; letter-spacing: 0.09em; text-transform: uppercase; line-height: 16px; color: var(--up-accent-hi); }
.up-root .up-sec-ready { color: var(--up-green-t); }
.up-root .up-sec-limited { color: var(--up-amber-t); }
.up-root .up-sec-blocked { color: var(--up-red-t); }
.up-root .up-sec-report { color: var(--up-accent-hi); }
.up-root .up-sec-none { color: var(--up-text-3); }
.up-root .up-caret { width: 10px; height: 10px; display: inline-flex; margin-left: -1px; }
.up-root .up-caret .up-icon { width: 10px; height: 10px; stroke-width: 2; transition: transform 150ms ease; }
.up-root .up-section[aria-expanded="true"] .up-caret .up-icon { transform: rotate(90deg); }
.up-root .up-count { min-width: 17px; height: 15px; padding: 0 5px; border-radius: 8px; text-align: center; line-height: 15px;
  font-size: 9.5px; letter-spacing: 0; color: var(--up-text-2); background: rgba(255, 255, 255, 0.07); }
.up-root .up-rule { flex: 1; height: 1px; margin-left: 4px; background: linear-gradient(90deg, rgba(255, 255, 255, 0.1), transparent); }

/* account rows */
.up-root .up-account { border-radius: 8px; }
.up-root .up-account.up-open { margin: 2px 0; padding-bottom: 4px; background: rgba(255, 255, 255, 0.03); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.035); }
.up-root .up-account-name, .up-root .up-srow { display: flex; align-items: center; gap: 6px; height: 26px; padding: 0 7px; border-radius: 7px; }
.up-root .up-name { font-weight: 600; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.up-root .up-srow .up-name { flex: none; max-width: 60%; }
.up-root .up-detail { flex: 1 1 auto; text-align: right; font-size: 11px; color: var(--up-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.up-root .up-detail .up-v { color: var(--up-text-2); font-weight: 600; }
.up-root .up-right { flex: none; min-width: 66px; text-align: right; font-size: 11px; color: var(--up-text-3); white-space: nowrap; }
.up-root .up-right .up-v { color: var(--up-text-2); font-weight: 600; }
.up-root .up-right-back .up-v { color: var(--up-red-t); }
.up-root .up-account-worst { margin-left: auto; color: var(--up-text-3); font-weight: 500; font-size: 11px; white-space: nowrap; }
.up-root .up-plan { flex: 0 1 auto; min-width: 0; font-size: 10px; font-weight: 500; color: var(--up-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.up-root .up-srow .up-plan { flex: 0 100 auto; }
.up-root .up-detail-report { color: var(--up-text-2); }

/* usage report extras: resets pills, key/value lines, balance bar */
.up-root .up-resets-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 0 7px 4px 23px; }
.up-root .up-reset-pill { flex: none; display: inline-flex; align-items: center; height: 16px; line-height: 16px; padding: 0 6px; border-radius: 8px;
  font-size: 10px; font-weight: 600; white-space: nowrap; cursor: help; color: var(--up-accent-hi);
  background: color-mix(in srgb, var(--up-accent) 18%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--up-accent) 44%, transparent); }
.up-root .up-reset-inline { margin-left: auto; }
.up-root .up-extra-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-height: 18px; line-height: 18px;
  padding: 0 7px 0 23px; font-size: 10.5px; color: var(--up-text-2); border-radius: 5px; }
.up-root .up-extra-row:hover { background: rgba(255, 255, 255, 0.04); }
.up-root .up-extra-label { flex: none; color: var(--up-text-3); white-space: nowrap; }
.up-root .up-extra-val { flex: 1 1 auto; min-width: 0; text-align: right; color: var(--up-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.up-root .up-extra-em .up-extra-val { color: var(--up-text); font-weight: 600; }
.up-root .up-extra-muted .up-extra-val { color: var(--up-text-3); }
.up-root .up-extra-note { display: block; font-style: italic; color: var(--up-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.up-root .up-extra-plain { display: block; color: var(--up-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.up-root .up-balance-detail { grid-column: 4 / -1; text-align: right; font-size: 10.5px; color: var(--up-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.up-root .up-report-stale { color: var(--up-text-3); }

/* limit rows */
.up-root .up-row { display: grid; grid-template-columns: minmax(56px, 80px) minmax(28px, 1fr) 34px 44px 46px; align-items: center; gap: 6px;
  height: 21px; padding: 0 7px 0 23px; color: var(--up-text-2); border-radius: 6px; }
.up-root .up-window { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 11px; }
.up-root .up-bar { position: relative; height: 5px; border-radius: 3px; background: rgba(255, 255, 255, 0.085); }
.up-root .up-bar::after { content: ""; position: absolute; left: 80%; top: -2px; bottom: -2px; width: 1px; border-radius: 1px; background: rgba(255, 255, 255, 0.3); }
.up-root .up-fill { display: block; height: 100%; border-radius: 3px; background: var(--up-grey); transition: width 200ms ease-out; }
.up-root .up-fill:not([style*="width: 0%"]) { min-width: 3px; }
.up-root .up-fill.up-green { background: linear-gradient(90deg, #2fb57a, var(--up-green)); }
.up-root .up-fill.up-amber { background: linear-gradient(90deg, #e0992a, var(--up-amber)); }
.up-root .up-fill.up-red { background: var(--up-red) repeating-linear-gradient(-45deg, rgba(0, 0, 0, 0.3) 0 2px, transparent 2px 4.5px); }
.up-root .up-fill.up-freed { background: rgba(63, 207, 142, 0.4); }
.up-root .up-pct { text-align: right; font-size: 12px; font-weight: 600; color: var(--up-text); white-space: nowrap; }
.up-root .up-pct-sign { margin-left: 1px; font-size: 9.5px; font-weight: 500; color: var(--up-text-3); }
.up-root .up-pct.up-muted { color: var(--up-text-3); }
.up-root .up-reset { text-align: right; font-size: 11px; color: var(--up-text-3); white-space: nowrap; }
.up-root .up-credit-text { grid-column: 2 / -1; text-align: right; font-size: 11px; color: var(--up-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.up-root .up-credit-left, .up-root .up-credit-used { color: var(--up-text); font-weight: 600; }
.up-root .up-none { grid-column: 2 / -1; font-size: 11px; font-style: italic; color: var(--up-text-3); }

/* sparkline */
.up-root .up-spark { width: 44px; height: 16px; }
.up-root .up-spark-area { fill: rgba(127, 163, 196, 0.11); stroke: none; }
.up-root .up-spark-line { fill: none; stroke: #86a9c9; stroke-width: 1.25; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.up-root .up-spark-cap { stroke: rgba(255, 255, 255, 0.18); stroke-width: 1; stroke-dasharray: 1 2; vector-effect: non-scaling-stroke; }
.up-root .up-spark-high { stroke: rgba(243, 178, 62, 0.22); stroke-width: 1; vector-effect: non-scaling-stroke; }
.up-root .up-spark-none { stroke: rgba(255, 255, 255, 0.12); stroke-width: 1; stroke-dasharray: 2 2; vector-effect: non-scaling-stroke; }
.up-root .up-spark-end { fill: #86a9c9; stroke: #0d1116; stroke-width: 1; vector-effect: non-scaling-stroke; }
.up-root .up-spark-end.up-green { fill: var(--up-green); }
.up-root .up-spark-end.up-amber { fill: var(--up-amber); }
.up-root .up-spark-end.up-red { fill: var(--up-red); }
.up-root .up-spark-end.up-freed { fill: var(--up-green-t); }

/* text helpers */
.up-root .up-red-text { color: var(--up-red-t) !important; }
.up-root .up-warn-text { color: var(--up-amber-t) !important; }
.up-root .up-freed-text { color: var(--up-green-t) !important; }
.up-root .up-muted { color: var(--up-text-3); }

/* footer */
.up-root .up-footer { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 4px 24px 4px 12px;
  font-size: 10.5px; color: var(--up-text-3); border-top: 1px solid var(--up-line); background: rgba(0, 0, 0, 0.14); }
.up-root .up-refresh { width: 22px; height: 22px; border-radius: 6px; color: var(--up-text-3); }
.up-root .up-refresh .up-icon { width: 12px; height: 12px; stroke-width: 1.7; transition: transform 180ms ease; }
.up-root .up-refresh:active .up-icon { transform: rotate(-120deg); }

/* empty / error states */
.up-root .up-empty { padding: 14px 6px 10px; color: var(--up-text-3); display: flex; flex-direction: column; gap: 4px; }
.up-root .up-empty-title { color: var(--up-text); font-weight: 600; font-size: 12.5px; margin-bottom: 2px; }
.up-root .up-path { font-family: var(--code-font, ui-monospace, Menlo, monospace); font-size: 10px; color: var(--up-text-2); word-break: break-all;
  user-select: text; padding: 5px 7px; border-radius: 6px; background: rgba(0, 0, 0, 0.32); border: 1px solid var(--up-line); }

/* collapsed: one 32 px round button docked in Discord's server header. The ring colour (with a soft static glow) gives the worst state; a shape
   badge on the edge repeats it for colour-blind viewers. The root itself turns into the circle's box. */
.up-root.up-collapsed { width: 32px; height: 32px; min-width: 0; overflow: visible; background: none; border: 0; border-radius: 50%; box-shadow: none; }
.up-root.up-collapsed::before { display: none; }
/* sidebar hidden: the circle sits in the title bar at 24 px. Only the round button is drawn smaller, so its hover
   card keeps its full size (scaling the whole panel shrank the card too). */
html[data-cv-nosidebar] .up-root.up-collapsed { transform: none !important; width: 24px; height: 24px; -webkit-app-region: no-drag; }
html[data-cv-nosidebar] .up-root.up-collapsed .up-orb { transform: scale(0.75); transform-origin: top left; }
.up-root { transform-origin: top right; }
.up-root .up-orb { position: absolute; inset: 0; width: 32px; height: 32px; border-radius: 50%; color: var(--up-accent-hi); cursor: pointer;
  --up-ring: rgba(130, 141, 152, 0.55); --up-glow: transparent;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.94), rgba(10, 13, 17, 0.94)); border: 1.5px solid var(--up-ring);
  box-shadow: 0 0 10px -1px var(--up-glow), 0 6px 16px -6px rgba(0, 0, 0, 0.7), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  transition: border-color 160ms ease, box-shadow 160ms ease, background-color 120ms ease; animation: up-orb-in 140ms ease-out; }
.up-root .up-orb-green { --up-ring: rgba(63, 207, 142, 0.85); --up-glow: rgba(63, 207, 142, 0.3); }
.up-root .up-orb-amber { --up-ring: rgba(243, 178, 62, 0.9); --up-glow: rgba(243, 178, 62, 0.4); }
.up-root .up-orb-red { --up-ring: rgba(242, 86, 92, 0.95); --up-glow: rgba(242, 86, 92, 0.55); }
.up-root .up-orb-grey { --up-ring: rgba(130, 141, 152, 0.55); --up-glow: transparent; }
.up-root .up-orb:hover { background: linear-gradient(180deg, rgba(29, 37, 45, 0.96), rgba(15, 19, 24, 0.96)); }
.up-root .up-orb .up-icon-logo { width: 15px; height: 15px; }
.up-root .up-orb:focus-visible { outline: 2px solid var(--up-accent-hi); outline-offset: 2px; }
.up-root .up-orb-badge { position: absolute; top: -3px; right: -3px; width: 12px; height: 12px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
  background: #0b0f13; box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.16); }
.up-root .up-orb-badge::before { content: ""; display: block; }
.up-root .up-orb-badge-amber::before { width: 7px; height: 6px; margin-top: -1px; background: var(--up-amber); clip-path: polygon(50% 0, 100% 100%, 0 100%); }
.up-root .up-orb-badge-red::before { width: 6px; height: 6px; border-radius: 1.5px; background: linear-gradient(#fff, #fff) center / 66% 1.25px no-repeat, var(--up-red); }
.up-root .up-orb-badge-grey::before { width: 5px; height: 5px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--up-text-3); }
.up-root .up-orb-badge-stale { color: var(--up-amber-t); box-shadow: 0 0 0 1px rgba(243, 178, 62, 0.7); }
.up-root .up-orb-badge-stale::before { display: none; }
.up-root .up-orb-badge .up-icon { width: 8px; height: 8px; stroke-width: 2; }
@keyframes up-orb-in { from { opacity: 0; transform: scale(0.7); } }

/* hover / focus card beside the circle; never takes the pointer, so clicks and drags go to the circle */
.up-root .up-card { position: absolute; left: var(--up-card-x, -150px); top: var(--up-card-y, 40px); width: max-content; max-width: min(360px, calc(100vw - 16px));
  max-height: calc(100vh - 16px); overflow: hidden; pointer-events: none; visibility: hidden; opacity: 0; transform: translateY(-4px);
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.96), rgba(10, 13, 17, 0.96)); border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 10px;
  box-shadow: 0 14px 36px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s linear 120ms; }
.up-root.up-card-above .up-card { transform: translateY(4px); }
.up-root .up-orb:hover ~ .up-card, .up-root .up-orb:focus-visible ~ .up-card { visibility: visible; opacity: 1; transform: none;
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s; }
.up-root .up-card-head { display: flex; align-items: center; gap: 10px; padding: 7px 10px 7px 11px; border-bottom: 1px solid var(--up-line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015)); }
.up-root .up-card .up-chip { cursor: default; }
.up-root .up-card .up-summary { flex-wrap: nowrap; }
.up-root .up-card .up-mini { padding: 6px 11px 8px; }

.up-root .up-mini { padding: 7px 12px 9px; display: flex; flex-direction: column; gap: 2px; }
.up-root .up-mini-line { display: flex; align-items: baseline; gap: 8px; font-size: 11.5px; line-height: 18px; color: var(--up-text-2); }
.up-root .up-mini-label { flex: none; width: 38px; font-size: 9.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--up-green-t); }
.up-root .up-mini-names { min-width: 0; color: var(--up-text); font-weight: 500; }
.up-root .up-mini-when { margin-left: auto; padding-left: 10px; white-space: nowrap; color: var(--up-text-2); }

/* resize grip: a small triangle of dots */
.up-root .up-grip { position: absolute; right: 0; bottom: 0; width: 18px; height: 18px; cursor: nwse-resize; color: rgba(255, 255, 255, 0.26); }
.up-root .up-grip::before { content: ""; position: absolute; right: 4px; bottom: 4px; width: 2px; height: 2px; border-radius: 1px; background: currentColor;
  box-shadow: -4px 0 0 currentColor, 0 -4px 0 currentColor, -8px 0 0 currentColor, -4px -4px 0 currentColor, 0 -8px 0 currentColor; }
.up-root .up-grip:hover { color: var(--up-accent-hi); }

/* hover / pressed / focus */
.up-root .up-toggle, .up-root .up-mode, .up-root .up-refresh, .up-root .up-seg-btn, .up-root .up-srow, .up-root .up-account-name, .up-root .up-section, .up-root .up-row {
  transition: background-color 120ms ease, color 120ms ease; }
.up-root .up-toggle:hover, .up-root .up-mode:hover, .up-root .up-refresh:hover { color: var(--up-text); background: rgba(255, 255, 255, 0.08); }
.up-root .up-toggle:active, .up-root .up-mode:active, .up-root .up-refresh:active { background: rgba(255, 255, 255, 0.13); }
.up-root .up-seg-btn:not(.up-on):hover { color: var(--up-text-2); background: rgba(255, 255, 255, 0.06); }
.up-root .up-seg-btn:not(.up-on):active { background: rgba(255, 255, 255, 0.1); }
.up-root .up-srow:hover, .up-root .up-account-name:hover { background: rgba(255, 255, 255, 0.055); }
.up-root .up-srow:active, .up-root .up-account-name:active { background: rgba(255, 255, 255, 0.085); }
.up-root .up-section:hover { background: rgba(255, 255, 255, 0.04); }
.up-root .up-row:hover { background: rgba(255, 255, 255, 0.04); }
.up-root :focus { outline: none; }
.up-root :focus-visible { outline: 2px solid var(--up-accent-hi); outline-offset: -2px; }
.up-root .up-header:focus-visible { outline-offset: -3px; border-radius: 11px 11px 0 0; }

/* newly shown rows fade in once (re-renders reuse nodes, so the 30 s refresh does not replay it) */
@keyframes up-in { from { opacity: 0; transform: translateY(-2px); } }
.up-root .up-row, .up-root .up-banner { animation: up-in 160ms ease-out; }
@media (prefers-reduced-motion: reduce) {
  .up-root, .up-root *, .up-root *::before, .up-root *::after { transition: none !important; animation: none !important; }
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
