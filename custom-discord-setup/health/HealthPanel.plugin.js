/**
 * @name HealthPanel
 * @author CCDM
 * @version 1.3.1
 * @description Floating always-on-top laptop health panel (CPU, memory, GPU, heat, disk, battery, network, top apps). Reads a local JSON file written by health-export.py; makes no network requests.
 */

const REFRESH_MS = 5000;       // re-read health.json this often while Discord is visible
const STALE_S = 90;            // generated_at older than this = stale (the collector writes every 15 s)
const MARGIN = 8;              // keep this many px between panel and window edge
const MIN_W = 280, MIN_H = 140;
const DEFAULT_RIGHT = 366;     // sits left of UsagePanel's default spot (24 px from the right, 330 px wide) with a 12 px gap
const DEFAULT_Y = 80;
const SPAN_S = 1800;           // sparklines cover the last 30 minutes
const CARD_GAP = 8;            // px between the docked circle and its hover card
const DOCK_SIZE = 32;          // docked circle, the size of Discord's Invite button
const DOCK_GAP = 8;            // px between the docked circles and the Invite button
const DOCK_POLL_MS = 1000;     // re-check the server header this often (it comes and goes with the view)
// Dock when Discord's server header is absent and no spot is known yet (UsagePanel takes 296 when present).
const DEFAULT_DOCK = {x: 256, y: 41}, DEFAULT_DOCK_SOLO = {x: 296, y: 41};

// ok below the first number, warning from the first, critical from the second.
const TH = {
    cpu: [70, 90],             // % of all cores, 1-minute average
    gpu: [70, 90],             // % device utilisation, 1-minute average
    soc: [90, 105],            // hottest SoC die sensor, degrees C
    diskGB: [25, 10],          // free space, GB (warning below 25, critical below 10)
    batt: [20, 10],            // charge % while on battery (warning at or below 20, critical at or below 10)
    battTemp: [40, 45],        // battery pack, degrees C
    battCap: 80,               // maximum capacity below this = service
};

const RANK = {none: 0, info: 0, ok: 1, warn: 2, crit: 3};

module.exports = class HealthPanel {
    constructor() {
        this.fs = require("fs");
        this.path = require("path");
        this.dataFile = this.path.join(BdApi.Plugins.folder, "..", "usage-panel", "health.json");
        this.root = null;
        this.timer = null;
        this.data = null;      // last good parsed file
        this.raw = null;       // last raw text, to skip re-parsing an unchanged file
        this.error = null;     // "missing" | "invalid" | null
        this.lastKey = null;   // skips rendering when nothing visible would change
        this.state = Object.assign({x: null, y: DEFAULT_Y, right: DEFAULT_RIGHT, w: null, h: null, collapsed: false, mode: "float", folds: {}, tab: "cpu"},
            BdApi.Data.load("HealthPanel", "state") || {});
        if (this.state.mode !== "attached") this.state.mode = "float";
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
        BdApi.DOM.addStyle("HealthPanel", CSS);
        this.root = el("div", "hp-root");
        this.root.setAttribute("role", "region");
        this.root.setAttribute("aria-label", "Laptop health");
        this.root.addEventListener("click", event => this.onClick(event));
        this.root.addEventListener("keydown", event => this.onKey(event));
        this.root.addEventListener("mousedown", event => this.onMouseDown(event));
        this.root.addEventListener("dblclick", event => {
            // A double click on the circle can land its second click on the freshly opened header; ignore that one.
            if (performance.now() - (this.toggledAt || 0) < 500) return;
            if (event.target.closest(".hp-header") && !event.target.closest("button")) this.toggleCollapsed();
        });
        this.lastKey = null; // a fresh, empty root: render even if the data did not change since the last start
        document.body.appendChild(this.root);
        window.addEventListener("resize", this.onResize);
        // ChannelPanes hiding / showing the sidebar moves the circle at once (the 1 s dock check is for header changes).
        this.barObserver = new MutationObserver(this.onResize);
        this.barObserver.observe(document.documentElement, {attributes: true, attributeFilter: ["data-cv-nosidebar"]});
        document.addEventListener("visibilitychange", this.onVisible);
        this._dkStart = true;
        this.refresh(true);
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
        BdApi.DOM.removeStyle("HealthPanel");
        if (window.__dcDock) {
            const dock = dkDock();
            dock.hint(false);
            if (this.root) dock.release("health");
        }
        if (this.root) this.root.remove();
        this.root = null;
    }

    save() { BdApi.Data.save("HealthPanel", "state", this.state); }

    refresh(force) { this.load(); this.render(force); }

    // Reads health.json. A failed read keeps the last good data and records why.
    load() {
        let text;
        try { text = String(this.fs.readFileSync(this.dataFile, "utf8")); }
        catch (error) { this.error = "missing"; this.raw = null; return; }
        if (text === this.raw && this.data) { this.error = null; return; }
        try {
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== "object" || typeof parsed.generated_at !== "string" || !(isObj(parsed.cpu) || isObj(parsed.memory))) throw new Error("not a health file");
            this.data = parsed; this.raw = text; this.error = null;
        } catch (error) { this.error = "invalid"; this.raw = null; }
    }

    // ---- state helpers -------------------------------------------------

    folded(key) {
        if (key in this.state.folds) return !!this.state.folds[key];
        return key.startsWith("m:"); // metric details start folded; the Top apps section starts open
    }

    toggleFold(key) { this.state.folds[key] = !this.folded(key); this.save(); this.render(true); }

    // Collapsing sends the circle to its dock in Discord's server header; expanding opens the panel at its own
    // remembered position and size (x / right / y / w / h). The two never move each other.
    toggleCollapsed() {
        const root = this.root;
        const hadFocus = root.contains(document.activeElement);
        this.state.collapsed = !this.state.collapsed;
        this.toggledAt = performance.now();
        this.save();
        this.render(true);
        if (hadFocus) {
            const target = root.querySelector(this.state.collapsed ? ".hp-orb" : ".hp-toggle");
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
        this.render(true);
    }

    // ---- events (delegated, so re-rendering never loses listeners) -----

    onClick(event) {
        const target = event.target.closest("[data-act]");
        if (target && this.root.contains(target)) {
            const act = target.getAttribute("data-act");
            if (act === "fold") this.toggleFold(target.getAttribute("data-fold"));
            else if (act === "collapse") this.toggleCollapsed();
            else if (act === "mode") this.toggleMode();
            else if (act === "col") dkDock().toggleColumn("health");
            else if (act === "tab") { this.state.tab = target.getAttribute("data-tab"); this.save(); this.render(true); }
            else if (act === "refresh") { this.raw = null; this.refresh(true); }
            return;
        }
        if (this.root.classList.contains("dk-tab") && event.target.closest(".hp-header") && !event.target.closest("button")) {
            if (this._dragMoved) { this._dragMoved = false; return; }
            this.toggledAt = performance.now();
            dkDock().open("health");
        }
    }

    onKey(event) {
        const target = event.target;
        if ((event.key === "Enter" || event.key === " ") && target.classList.contains("hp-header") && this.root.classList.contains("dk-tab")) {
            event.preventDefault();
            this.toggledAt = performance.now();
            dkDock().open("health");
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
        if (target.classList.contains("hp-header") && event.key.startsWith("Arrow")) {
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
        if (event.target.closest(".hp-grip")) return this.startResize(event);
        if (event.target.closest(".hp-header") && !event.target.closest("button")) return this.startDrag(event);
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
                this.render(true);
                offX = Math.min(offX, Math.max(24, this.root.offsetWidth - 24));
            }
            moved = true;
            this.root.classList.add("hp-dragging");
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
            this.root.classList.remove("hp-dragging");
            if (!moved) return;
            if (shouldAttach) {
                this.state.x = prevPos.x; this.state.right = prevPos.right; this.state.y = prevPos.y;
                this.state.mode = "attached";
                this._dropSlot = dropSlot;
                this.save();
                this.render(true);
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
            if (window.__dcDock) { const dock = dkDock(); if (dock.has("health")) dock.detach("health"); }
            root.classList.remove("hp-attached");
            return this.placeDocked(W, H);
        }
        if (this.state.mode === "attached") {
            if (this.dockHeader) this.observeDock(null);
            root.classList.add("hp-attached");
            for (const prop of ["left", "top", "right", "width", "height", "maxWidth", "maxHeight"]) {
                if (root.style[prop]) root.style[prop] = "";
            }
            const dropSlot = this._dropSlot || undefined;
            this._dropSlot = null;
            dkDock().attach("health", {el: root, order: 20, flex: "0 1 auto", minH: 120, restore: !!this._dkStart, slot: dropSlot});
            return;
        }
        if (window.__dcDock) { const dock = dkDock(); if (dock.has("health")) dock.detach("health"); }
        root.classList.remove("hp-attached");
        if (this.dockHeader) this.observeDock(null); // nothing to track while the panel is open
        root.style.maxWidth = Math.max(MIN_W, W - 2 * MARGIN) + "px";
        root.style.maxHeight = Math.max(60, H - 2 * MARGIN) + "px";
        root.style.width = this.state.w ? clamp(this.state.w, MIN_W, W - 2 * MARGIN) + "px" : "";
        root.style.height = this.state.h ? clamp(this.state.h, MIN_H, H - 2 * MARGIN) + "px" : "";
        const width = root.offsetWidth, height = root.offsetHeight;
        let x = this.state.right !== null && this.state.right !== undefined ? W - width - this.state.right
            : this.state.x !== null && this.state.x !== undefined ? this.state.x : W - width - DEFAULT_RIGHT;
        x = clamp(x, MARGIN, W - width - MARGIN);
        const y = clamp(this.state.y, MARGIN, H - height - MARGIN);
        const left = x + "px", top = y + "px";
        if (root.style.left !== left) root.style.left = left;
        if (root.style.top !== top) root.style.top = top;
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
    // header's right edge when there is no Invite button), HealthPanel DOCK_GAP further left when UsagePanel is on
    // the page (ControlsPanel lines up left of both). Class names carry hashed suffixes, so match by prefix.
    // Without a header (DMs, settings) the circle stays at the last spot seen, kept in state.dock.
    dockSpot(W, H) {
        // Sidebar hidden (ChannelPanes sets data-cv-nosidebar): sit in the title bar (x 180, 30 px a slot), right of its
        // toggle button, one slot after ControlsPanel when it is on the page.
        if (document.documentElement.hasAttribute("data-cv-nosidebar")) return {x: 180 + (document.querySelector(".dc-root") ? 30 : 0), y: 4};
        const header = document.querySelector('div[class*="sidebar_"] header[class*="header_"]');
        this.observeDock(header);
        let spot = null;
        const box = header ? header.getBoundingClientRect() : null;
        if (box && box.width > 0 && box.height > 0) {
            const invite = header.querySelector('[class*="inviteButton_"]');
            const ib = invite ? invite.getBoundingClientRect() : null;
            const right = ib && ib.width > 0 ? ib.left - DOCK_GAP : box.right - DOCK_GAP;
            spot = {x: Math.round(right - DOCK_SIZE - (document.querySelector(".up-root") ? DOCK_SIZE + DOCK_GAP : 0)), y: Math.round(box.top + (box.height - DOCK_SIZE) / 2)};
            const known = this.state.dock;
            if (!known || known.x !== spot.x || known.y !== spot.y) { this.state.dock = spot; this.saveSoon(); }
        } else {
            const known = this.state.dock;
            spot = known && typeof known.x === "number" && typeof known.y === "number" ? known : document.querySelector(".up-root") ? DEFAULT_DOCK : DEFAULT_DOCK_SOLO;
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
        const root = this.root, card = root.querySelector(".hp-card");
        if (!card) return;
        const cw = card.offsetWidth, ch = card.offsetHeight, size = root.offsetWidth || DOCK_SIZE; // 24 px in the title bar
        const above = y + size + CARD_GAP + ch > H - MARGIN && y - CARD_GAP - ch >= MARGIN;
        const left = clamp(x + size / 2 - cw / 2, MARGIN, W - cw - MARGIN);
        const top = above ? y - CARD_GAP - ch : clamp(y + size + CARD_GAP, MARGIN, H - ch - MARGIN);
        setVar(root, "--hp-card-x", Math.round(left - x) + "px");
        setVar(root, "--hp-card-y", Math.round(top - y) + "px");
        if (root.classList.contains("hp-card-above") !== above) root.classList.toggle("hp-card-above", above);
    }

    // ---- model -----------------------------------------------------------

    model(now) {
        const d = this.data;
        const generated = d ? Date.parse(d.generated_at) : NaN;
        const ageS = isNaN(generated) ? null : Math.max(0, Math.round((now - generated) / 1000));
        const m = {data: d, generated, ageS, stale: ageS !== null && ageS > STALE_S, metrics: [], issues: []};
        if (!d) return m;
        const hist = historyOf(d.history);
        const genS = isNaN(generated) ? now / 1000 : generated / 1000;
        const procs = isObj(d.processes) && d.processes.available !== false ? d.processes : null;
        const topCpu = procs && Array.isArray(procs.top_cpu) ? procs.top_cpu.filter(isObj) : [];
        const topMem = procs && Array.isArray(procs.top_mem) ? procs.top_mem.filter(isObj) : [];
        const cores = (isObj(d.cpu) && num(d.cpu.cores)) || (isObj(d.host) && num(d.host.cores)) || null;
        const cpuCulprit = topCpu[0] && num(topCpu[0].cpu) >= 20 ? appName(topCpu[0]) + " at " + Math.round(topCpu[0].cpu) + "%" : null;
        m.metrics = [
            cpuMetric(d.cpu, hist, genS, cpuCulprit, topCpu[0], cores),
            memoryMetric(d.memory, hist, genS, topMem[0]),
            gpuMetric(d.gpu, hist, genS),
            thermalMetric(d.thermal, d.battery, hist, genS, cpuCulprit),
            diskMetric(d.disk),
            batteryMetric(d.battery, hist, genS, cpuCulprit),
            networkMetric(d.network, hist, genS),
        ];
        for (const metric of m.metrics) for (const issue of metric.issues) m.issues.push(Object.assign({metric: metric.key}, issue));
        m.issues.sort((a, b) => RANK[b.state] - RANK[a.state]);
        const causes = new Set(); // name a culprit once: "Chip at 93°C" need not repeat "Unity at 1241%" from the CPU line
        m.issues = m.issues.map(issue => {
            if (!issue.cause || !causes.has(issue.cause)) { if (issue.cause) causes.add(issue.cause); return issue; }
            return Object.assign({}, issue, {cause: null});
        });
        m.worst = m.issues.length ? m.issues[0].state : "ok";
        m.topCpu = topCpu; m.topMem = topMem; m.procs = procs; m.cores = cores;
        m.memTotal = isObj(d.memory) ? num(d.memory.total_mb) : null;
        m.uptime = isObj(d.uptime) && d.uptime.available !== false ? num(d.uptime.seconds) : null;
        m.host = isObj(d.host) ? d.host : {};
        return m;
    }

    // ---- rendering ---------------------------------------------------------

    render(force) {
        if (!this.root) return;
        const now = Date.now();
        const m = this.model(now);
        // Nothing visible changes between two reads of the same file except the age text, which is bucketed.
        const key = [this.raw, this.error, m.stale, ageText(m.ageS), JSON.stringify(this.state.folds), this.state.tab, this.state.collapsed, this.state.mode].join("|");
        if (!force && key === this.lastKey) return;
        this.lastKey = key;
        const next = el("div");
        if (this.state.collapsed) {
            next.appendChild(this.orb(m));
            next.appendChild(this.card(m));
        } else {
            next.appendChild(this.header(m));
            const banner = this.banner(m, now);
            if (banner) next.appendChild(banner);
            if (m.data && m.issues.length) next.appendChild(this.alerts(m));
            next.appendChild(this.body(m));
            if (m.data) next.appendChild(this.footer(m));
            const grip = keyed("div", "hp-grip", "grip");
            grip.title = "Drag to resize. Double-click to reset size.";
            next.appendChild(grip);
        }
        morphChildren(this.root, next);
        this.root.classList.toggle("hp-collapsed", !!this.state.collapsed);
        this.root.classList.toggle("hp-attached", !this.state.collapsed && this.state.mode === "attached");
        this.root.classList.toggle("hp-stale", m.stale);
        this.root.classList.toggle("hp-has-crit", !!m.data && m.worst === "crit");
        this.root.classList.toggle("hp-has-warn", !!m.data && m.worst === "warn");
        const grip = this.root.querySelector(".hp-grip");
        if (grip && !grip.hpBound) {
            grip.hpBound = true;
            grip.addEventListener("dblclick", () => { this.state.w = null; this.state.h = null; this.save(); this.place(); });
        }
        this.place();
    }

    header(m) {
        const header = keyed("div", "hp-header", "hdr");
        header.setAttribute("tabindex", "0");
        header.title = "Drag to move · double-click to collapse · arrow keys move when focused";
        const title = el("span", "hp-title");
        const logo = title.appendChild(icon("pulse"));
        title.appendChild(el("span", null, "Health"));
        header.appendChild(title);
        header.appendChild(this.summaryChips(m));
        if (m.data && m.stale) {
            const stale = el("span", "hp-chip hp-stale-chip");
            stale.appendChild(icon("clock"));
            stale.appendChild(el("span", "hp-sr", "stale"));
            stale.title = "health.json was written " + ago(m.ageS) + " (" + clock(m.generated) + "). The numbers may be out of date.";
            title.replaceChild(stale, logo); // takes the logo's place so the header keeps to one line
        }
        const attached = this.state.mode === "attached";
        if (attached) {
            const colBtn = el("button", "hp-mode dk-col-btn");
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
        const modeBtn = el("button", "hp-mode" + (attached ? " hp-mode-on" : ""));
        modeBtn.appendChild(icon(attached ? "float" : "dock"));
        modeBtn.setAttribute("type", "button");
        modeBtn.setAttribute("data-act", "mode");
        modeBtn.setAttribute("aria-pressed", String(attached));
        modeBtn.setAttribute("aria-label", attached ? "Float" : "Attach to the right side");
        modeBtn.title = attached ? "Float" : "Attach to the right side";
        header.appendChild(modeBtn);
        const toggle = el("button", "hp-toggle");
        toggle.appendChild(icon("chevron"));
        toggle.setAttribute("aria-label", this.state.collapsed ? "Expand panel" : "Collapse panel");
        toggle.setAttribute("type", "button");
        toggle.setAttribute("data-act", "collapse");
        toggle.setAttribute("aria-expanded", String(!this.state.collapsed));
        toggle.title = this.state.collapsed ? "Expand (shows every metric and the top apps)" : "Collapse (Esc)";
        header.appendChild(toggle);
        return header;
    }

    // "All good" or the worst issues as chips, used by the header and by the collapsed circle's hover card.
    summaryChips(m) {
        const chips = el("span", "hp-summary");
        if (!m.data) chips.appendChild(el("span", "hp-chip hp-grey", this.error === "invalid" ? "bad file" : "no data"));
        else {
            if (!m.issues.length) {
                const ok = el("span", "hp-chip hp-ok");
                ok.appendChild(el("span", "hp-shape hp-ok"));
                ok.appendChild(document.createTextNode("All good"));
                ok.title = "Every metric is inside its normal range. Hover a row to see its thresholds.";
                chips.appendChild(ok);
            } else {
                const seen = new Set(), shown = [];
                for (const issue of m.issues) if (!seen.has(issue.metric)) { seen.add(issue.metric); shown.push(issue); }
                for (const issue of shown.slice(0, 3)) {
                    const chip = el("span", "hp-chip hp-" + issue.state);
                    chip.appendChild(el("span", "hp-shape hp-" + issue.state));
                    chip.appendChild(document.createTextNode(issue.chip));
                    chip.title = (issue.state === "crit" ? "Critical: " : "Warning: ") + issue.title + (issue.cause ? " · " + issue.cause : "") + "\n" + issue.rule;
                    chips.appendChild(chip);
                }
                if (shown.length > 3) {
                    const more = el("span", "hp-chip hp-grey", "+" + (shown.length - 3));
                    more.title = shown.slice(3).map(i => i.title).join("\n");
                    chips.appendChild(more);
                }
            }
        }
        return chips;
    }

    // The four numbers that matter most (plus GPU / disk when they are not fine): [key, label, metric].
    miniCells(m) {
        const by = {};
        for (const metric of m.metrics) by[metric.key] = metric;
        const cells = [["cpu", "CPU"], ["memory", "MEM"], ["thermal", "TEMP"], ["battery", "BAT"]];
        for (const extra of ["gpu", "disk"]) if (by[extra] && RANK[by[extra].state] >= RANK.warn) cells.push([extra, extra === "gpu" ? "GPU" : "DISK"]);
        return cells.map(([key, label]) => [key, label, by[key]]);
    }

    // Worst state for the collapsed circle: crit > warn > ok; stale or no data = grey.
    orbState(m) {
        let state, label;
        if (!m.data) {
            state = "none";
            label = "Health: " + (this.error === "invalid" ? "health.json is not valid JSON" : "no data yet") + ".";
        } else {
            state = m.stale ? "stale" : m.worst;
            const seen = new Set(), issues = [];
            for (const issue of m.issues) if (!seen.has(issue.metric) && seen.size < 2) { seen.add(issue.metric); issues.push(issue); }
            label = "Health: " + (issues.length ? issues.map(i => (i.state === "crit" ? "critical, " : "warning, ") + i.title + (i.cause ? " (" + i.cause + ")" : "")).join("; ") : "all good") + ". " +
                this.miniCells(m).map(([, label, metric]) => label + " " + (metric.mini || "unavailable")).join(", ") + ".";
            if (m.stale) label += " Data is " + ago(m.ageS).replace(" ago", "") + " old.";
            if (this.error) label += " " + (this.error === "missing" ? "health.json could not be read" : "health.json is not valid JSON") + "; showing the last good data.";
        }
        return {state, label: label + " Expand panel",
            ring: {ok: "green", warn: "amber", crit: "red"}[state] || "grey",
            badge: {warn: "amber", crit: "red", none: "grey", stale: "stale"}[state] || null};
    }

    // Collapsed view: one round button with the panel's icon. The ring colour and a shape badge on its
    // edge give the worst state.
    orb(m) {
        const s = this.orbState(m);
        const orb = keyed("button", "hp-orb hp-orb-" + s.ring, "orb");
        orb.setAttribute("type", "button");
        orb.setAttribute("data-act", "collapse");
        orb.setAttribute("data-state", s.state);
        orb.setAttribute("aria-expanded", "false");
        orb.setAttribute("aria-label", s.label);
        orb.appendChild(icon("pulse"));
        if (s.badge) {
            const badge = keyed("span", "hp-orb-badge hp-orb-badge-" + s.badge, "badge");
            if (s.badge === "stale") badge.appendChild(icon("clock"));
            orb.appendChild(badge);
        }
        return orb;
    }

    // Hover / focus card below the docked circle: the summary the collapsed pill used to show. It never takes
    // the pointer (pointer-events: none), so it cannot block a click or a drag.
    card(m) {
        const card = keyed("div", "hp-card", "card");
        card.setAttribute("aria-hidden", "true"); // the circle's aria-label carries the same summary
        const head = el("div", "hp-card-head");
        const title = el("span", "hp-title");
        title.appendChild(icon("pulse"));
        title.appendChild(el("span", null, "Health"));
        head.appendChild(title);
        head.appendChild(this.summaryChips(m));
        card.appendChild(head);
        card.appendChild(this.mini(m));
        return card;
    }

    // Card body: the four numbers that matter most, plus what is wrong and who is causing it.
    mini(m) {
        const box = keyed("div", "hp-mini", "mini");
        if (!m.data) {
            box.appendChild(el("div", "hp-mini-line hp-muted", this.error === "invalid" ? "health.json is not valid JSON" : "Waiting for health.json"));
            return box;
        }
        const strip = el("div", "hp-mini-strip");
        for (const [key, label, metric] of this.miniCells(m)) {
            const cell = keyed("span", "hp-cell", "c:" + key);
            cell.appendChild(el("span", "hp-shape hp-" + metric.state));
            cell.appendChild(el("span", "hp-cell-label", label));
            cell.appendChild(el("span", "hp-cell-value", metric.mini || "–"));
            if (key === "battery" && metric.plugged) cell.appendChild(icon("plug"));
            cell.title = metric.tip;
            strip.appendChild(cell);
        }
        box.appendChild(strip);
        const seen = new Set();
        for (const issue of m.issues) {
            if (seen.has(issue.metric) || seen.size >= 2) continue;
            seen.add(issue.metric);
            box.appendChild(issueLine("hp-mini-issue", issue, "i:" + issue.metric));
        }
        if (m.stale) box.appendChild(el("div", "hp-mini-line hp-warn-text", "Data is " + ago(m.ageS).replace(" ago", "") + " old"));
        return box;
    }

    banner(m, now) {
        let text = null, cls = "hp-banner";
        if (this.error && m.data) {
            text = (this.error === "missing" ? "health.json could not be read" : "health.json is not valid JSON") +
                "; showing the last good data from " + clock(m.generated) + ".";
            cls += " hp-banner-bad";
        } else if (m.stale) {
            text = "Data is " + ago(m.ageS).replace(" ago", "") + " old (written " + clock(m.generated) + "). The collector may have stopped; numbers may be out of date.";
            cls += " hp-banner-warn";
        }
        if (!text) return null;
        const node = keyed("div", cls, "banner");
        node.setAttribute("role", "status");
        node.appendChild(icon(cls.includes("bad") ? "error" : "clock"));
        node.appendChild(el("span", "hp-banner-text", text));
        return node;
    }

    // What is wrong right now, worst first, each with the likely cause.
    alerts(m) {
        const box = keyed("div", "hp-alerts hp-alerts-" + m.worst, "alerts");
        box.setAttribute("role", "status");
        m.issues.slice(0, 4).forEach((issue, i) => box.appendChild(issueLine("hp-alert", issue, "al:" + i)));
        return box;
    }

    body(m) {
        const body = keyed("div", "hp-body", "body");
        if (!m.data) {
            const empty = el("div", "hp-empty");
            empty.appendChild(el("div", "hp-empty-title", this.error === "invalid" ? "health.json is not valid JSON" : "Waiting for health.json"));
            empty.appendChild(el("div", "hp-muted", "Expected at:"));
            empty.appendChild(el("div", "hp-path", this.dataFile));
            empty.appendChild(el("div", "hp-muted", "Written by health-export.py every 15 s; checked every 5 s."));
            body.appendChild(empty);
            return body;
        }
        for (const metric of m.metrics) body.appendChild(this.metricRow(metric));
        this.apps(body, m);
        return body;
    }

    metricRow(metric) {
        const key = "m:" + metric.key;
        const folded = this.folded(key);
        const wrap = keyed("div", "hp-metric" + (folded ? "" : " hp-open"), key);
        const row = foldButton("div", "hp-mrow hp-mrow-" + metric.key + " hp-s-" + metric.state, key, folded);
        row.appendChild(el("span", "hp-dot hp-" + metric.state));
        row.appendChild(el("span", "hp-label", metric.label));
        if (!metric.available) {
            row.appendChild(el("span", "hp-na", "unavailable"));
        } else if (metric.wide) {
            row.appendChild(metric.wide);
        } else {
            const bar = el("span", "hp-bar");
            if (metric.mark !== undefined) bar.style.setProperty("--hp-mark", metric.mark + "%");
            else bar.classList.add("hp-bar-nomark");
            const width = clamp(metric.bar || 0, 0, 100);
            const fill = el("span", "hp-fill hp-" + (metric.barState || metric.state) + (width > 0 ? "" : " hp-zero"));
            fill.style.width = width.toFixed(1) + "%";
            bar.appendChild(fill);
            row.appendChild(bar);
            const value = el("span", "hp-value", metric.value);
            if (metric.unit) value.appendChild(el("span", "hp-unit", metric.unit));
            row.appendChild(value);
        }
        if (metric.available) row.appendChild(metric.spark || el("span", "hp-spark-gap"));
        if (metric.right !== null) row.appendChild(el("span", "hp-right" + (RANK[metric.rightState] >= RANK.warn ? " hp-" + metric.rightState + "-text" : ""), metric.right || ""));
        row.title = metric.tip + "\nClick to " + (folded ? "show" : "hide") + " details";
        wrap.appendChild(row);
        if (!folded) {
            metric.details.forEach(([k, v, state], i) => {
                const line = keyed("div", "hp-detail", "d:" + metric.key + ":" + i);
                line.appendChild(el("span", "hp-dk", k));
                line.appendChild(el("span", "hp-dv" + (state && RANK[state] >= RANK.warn ? " hp-" + state + "-text" : ""), v));
                wrap.appendChild(line);
            });
        }
        return wrap;
    }

    apps(body, m) {
        const key = "sec:apps";
        const folded = this.folded(key);
        const head = keyed("div", "hp-section", key);
        const fold = foldButton("span", "hp-sec-fold", key, folded);
        const caret = el("span", "hp-caret");
        caret.appendChild(icon("caret"));
        fold.appendChild(caret);
        fold.appendChild(el("span", "hp-sec-label", "Top apps"));
        fold.title = "Heaviest apps right now; helper processes are added to their app (Discord Helper counts as Discord)." + (folded ? " (click to show)" : " (click to hide)");
        head.appendChild(fold);
        head.appendChild(el("span", "hp-rule"));
        const seg = el("span", "hp-seg");
        seg.setAttribute("role", "group");
        seg.setAttribute("aria-label", "Sort top apps by");
        const tab = this.state.tab === "mem" ? "mem" : "cpu";
        for (const [id, label, tip] of [["cpu", "CPU", "Sort by CPU use over the last sample"], ["mem", "Memory", "Sort by memory (physical footprint, as in Activity Monitor)"]]) {
            const button = el("button", "hp-seg-btn" + (tab === id ? " hp-on" : ""), label);
            button.setAttribute("type", "button");
            button.setAttribute("data-act", "tab");
            button.setAttribute("data-tab", id);
            button.setAttribute("aria-pressed", String(tab === id));
            button.title = tip;
            seg.appendChild(button);
        }
        head.appendChild(seg);
        body.appendChild(head);
        if (folded) return;
        if (!m.procs) {
            body.appendChild(keyed("div", "hp-app-none", "apps-none", "Process list unavailable" + (isObj(m.data.processes) && m.data.processes.reason ? ": " + m.data.processes.reason : "")));
            return;
        }
        const list = tab === "mem" ? m.topMem : m.topCpu;
        const estimate = m.procs.method !== "delta";
        list.slice(0, 5).forEach((app, i) => {
            const row = keyed("div", "hp-app", "a:" + i); // keyed by rank so a reshuffle only changes text, never moves nodes
            const name = el("span", "hp-app-name");
            name.appendChild(el("span", "hp-app-n", String(app.name || "?")));
            if (num(app.count) > 1) name.appendChild(el("span", "hp-app-count", "×" + app.count));
            row.appendChild(name);
            const cpu = num(app.cpu) || 0, mem = num(app.mem_mb) || 0;
            const share = tab === "mem" ? (m.memTotal ? 100 * mem / m.memTotal : 0) : (m.cores ? cpu / m.cores : 0);
            const bar = el("span", "hp-app-bar");
            const fill = el("span", "hp-app-fill" + (share > 0 ? "" : " hp-zero"));
            fill.style.width = clamp(share, 0, 100).toFixed(1) + "%";
            bar.appendChild(fill);
            row.appendChild(bar);
            row.appendChild(el("span", "hp-app-v", tab === "mem" ? fmtMB(mem) : fmtPct(cpu)));
            row.appendChild(el("span", "hp-app-v2", tab === "mem" ? fmtPct(cpu) : fmtMB(mem)));
            row.title = String(app.name) + (num(app.count) > 1 ? " · " + app.count + " processes added together" : "") +
                "\nCPU " + fmtPct(cpu) + (m.cores ? " (≈" + (cpu / 100).toFixed(1) + " of " + m.cores + " cores; 100% = one full core)" : "") +
                (estimate ? "\n  (ps running average; exact figures from the next sample)" : "\n  (average over the last " + Math.round(m.procs.sample_s || 15) + " s)") +
                "\nMemory " + fmtMB(mem) + (m.memTotal ? " (" + Math.round(100 * mem / m.memTotal) + "% of " + fmtMB(m.memTotal) + ")" : "") +
                "\nBar: share of the whole machine (" + (tab === "mem" ? "all memory" : "all cores") + ")";
            body.appendChild(row);
        });
    }

    footer(m) {
        const foot = keyed("div", "hp-footer" + (m.stale ? " hp-warn-text" : ""), "foot");
        const text = el("span", "hp-updated", "Updated " + (m.ageS === null ? "at unknown time" : ageText(m.ageS)));
        if (!isNaN(m.generated)) text.title = "health.json written " + longTime(m.generated) + ". The collector writes every 15 s; this panel re-reads every 5 s.";
        foot.appendChild(text);
        if (m.uptime !== null) {
            const up = el("span", "hp-uptime", "up " + fmtUptime(m.uptime));
            up.title = [m.host.model_name, m.host.chip, m.host.memory_gb ? m.host.memory_gb + " GB" : null].filter(Boolean).join(" · ") +
                "\nUp since " + longTime(Date.now() - m.uptime * 1000);
            foot.appendChild(up);
        }
        const button = el("button", "hp-refresh");
        button.appendChild(icon("refresh"));
        button.setAttribute("type", "button");
        button.setAttribute("data-act", "refresh");
        button.setAttribute("aria-label", "Re-read health.json now");
        button.title = "Re-read health.json now (it is also re-read every 5 s)";
        foot.appendChild(button);
        return foot;
    }
};

// ---- metric builders ---------------------------------------------------------
// Each returns {key, label, available, state, value, unit, bar, mark, spark, right, tip, details, issues, mini}.

function base(key, label, block) {
    const available = isObj(block) && block.available !== false;
    return {key, label, available, block: available ? block : null, state: available ? "ok" : "none", details: [], issues: [],
        tip: label + (available ? "" : ": unavailable" + (isObj(block) && block.reason ? " (" + block.reason + ")" : " (not in health.json)")), mini: null};
}

function unavailableDetails(metric, block) {
    metric.details.push(["Status", "unavailable"]);
    if (isObj(block) && block.reason) metric.details.push(["Reason", String(block.reason)]);
    return metric;
}

function levelOf(value, [warn, crit], lowIsBad) {
    if (value === null || value === undefined) return "none";
    if (lowIsBad) return value < crit ? "crit" : value < warn ? "warn" : "ok";
    return value >= crit ? "crit" : value >= warn ? "warn" : "ok";
}

function worst(...states) { return states.reduce((a, b) => RANK[b] > RANK[a] ? b : a, "ok"); }

function cpuMetric(block, hist, genS, culprit, top, cores) {
    const m = base("cpu", "CPU", block);
    if (!m.available) return unavailableDetails(m, block);
    const pct = num(block.percent);
    const avg = recentAvg(hist, "cpu", genS);
    const judged = avg !== null ? avg : pct;
    m.state = pct === null ? "none" : levelOf(judged, TH.cpu);
    m.value = pct === null ? "–" : String(Math.round(pct)); m.unit = "%"; m.bar = pct; m.mark = TH.cpu[0];
    const load = Array.isArray(block.load) ? block.load.map(num) : [];
    m.right = load[0] !== null && load[0] !== undefined ? "load " + load[0].toFixed(1) : "";
    m.spark = spark(hist, "cpu", genS, {min: 0, max: 100, line: TH.cpu[0], state: m.state, fmt: v => Math.round(v) + "%", what: "CPU use"});
    m.mini = pct === null ? null : Math.round(pct) + "%";
    const rule = "CPU: OK below " + TH.cpu[0] + "%, warning from " + TH.cpu[0] + "%, critical from " + TH.cpu[1] + "% (judged on the 1-minute average, so a short spike is not flagged).";
    m.tip = "CPU " + (pct === null ? "unknown" : Math.round(pct) + "% of all " + (cores || "") + " cores") + (avg !== null ? ", 1-minute average " + Math.round(avg) + "%" : "") +
        (load.length === 3 ? "\nLoad average " + load.map(v => v === null ? "?" : v.toFixed(2)).join(" / ") + " (1 / 5 / 15 min)" : "") + "\n" + rule;
    if (num(block.p_percent) !== null) m.details.push(["Performance cores", Math.round(block.p_percent) + "%" + (block.p_cores ? " of " + block.p_cores : "")]);
    if (num(block.e_percent) !== null) m.details.push(["Efficiency cores", Math.round(block.e_percent) + "%" + (block.e_cores ? " of " + block.e_cores : "")]);
    if (avg !== null) m.details.push(["1-minute average", Math.round(avg) + "%", m.state]);
    if (load.length === 3) m.details.push(["Load average", load.map(v => v === null ? "?" : v.toFixed(2)).join(" · ") + (cores ? "  (" + cores + " cores)" : "")]);
    if (top) m.details.push(["Busiest app", appName(top) + " " + fmtPct(top.cpu)]);
    if (RANK[m.state] >= RANK.warn) m.issues.push({state: m.state, chip: "CPU", title: "CPU " + Math.round(judged) + "%" + (avg !== null ? " for the last minute" : ""), cause: culprit, rule});
    return m;
}

function memoryMetric(block, hist, genS, top) {
    const m = base("memory", "Memory", block);
    if (!m.available) return unavailableDetails(m, block);
    const used = num(block.used_percent), pressure = String(block.pressure || "unknown");
    m.state = pressure === "critical" ? "crit" : pressure === "warning" ? "warn" : pressure === "normal" ? "ok" : "none";
    m.value = used === null ? "–" : String(Math.round(used)); m.unit = "%"; m.bar = used;
    m.barState = m.state; // the bar is coloured by pressure, not by how full it looks: macOS keeps memory full on purpose
    const swap = num(block.swap_used_mb);
    m.right = m.state === "warn" || m.state === "crit" ? pressure : swap ? "swap " + fmtMB(swap, true) : "pressure ok";
    m.rightState = m.state;
    m.spark = spark(hist, "mem", genS, {min: 0, max: 100, state: m.state, fmt: v => Math.round(v) + "%", what: "Memory used"});
    m.mini = used === null ? null : Math.round(used) + "%";
    const rule = "Memory follows macOS memory pressure: normal = OK, warning = warning, critical = critical. A full bar alone is normal on macOS.";
    m.tip = "Memory " + fmtMB(block.used_mb) + " used of " + fmtMB(block.total_mb) + ", pressure " + pressure +
        (swap !== null ? "\nSwap " + fmtMB(swap) + (num(block.swap_total_mb) ? " of " + fmtMB(block.swap_total_mb) : "") : "") + "\n" + rule;
    m.details.push(["Pressure", pressure + (num(block.free_percent) !== null ? " · " + block.free_percent + "% free by macOS' count" : ""), m.state]);
    m.details.push(["Used", fmtMB(block.used_mb) + " of " + fmtMB(block.total_mb)]);
    m.details.push(["Apps · wired · compressed", [block.app_mb, block.wired_mb, block.compressed_mb].map(v => fmtMB(v)).join(" · ")]);
    if (swap !== null) m.details.push(["Swap used", fmtMB(swap) + (num(block.swap_total_mb) ? " of " + fmtMB(block.swap_total_mb) : "")]);
    if (num(block.swapouts_per_s) !== null || num(block.swapins_per_s) !== null)
        m.details.push(["Swap traffic", "in " + fmtRateMB(block.swapins_per_s) + " · out " + fmtRateMB(block.swapouts_per_s)]);
    if (top) m.details.push(["Biggest app", appName(top) + " " + fmtMB(top.mem_mb)]);
    if (RANK[m.state] >= RANK.warn) m.issues.push({state: m.state, chip: "Memory", title: "Memory pressure " + pressure,
        cause: top ? appName(top) + " holds " + fmtMB(top.mem_mb) : swap ? fmtMB(swap) + " swapped" : null, rule});
    return m;
}

function gpuMetric(block, hist, genS) {
    const m = base("gpu", "GPU", block);
    if (!m.available) return unavailableDetails(m, block);
    const pct = num(block.percent);
    const avg = recentAvg(hist, "gpu", genS);
    const judged = avg !== null ? avg : pct;
    m.state = pct === null ? "none" : levelOf(judged, TH.gpu);
    m.value = pct === null ? "–" : String(Math.round(pct)); m.unit = "%"; m.bar = pct; m.mark = TH.gpu[0];
    m.right = num(block.memory_mb) !== null ? "mem " + fmtMB(block.memory_mb, true) : "";
    m.spark = spark(hist, "gpu", genS, {min: 0, max: 100, line: TH.gpu[0], state: m.state, fmt: v => Math.round(v) + "%", what: "GPU use"});
    m.mini = pct === null ? null : Math.round(pct) + "%";
    const rule = "GPU: OK below " + TH.gpu[0] + "%, warning from " + TH.gpu[0] + "%, critical from " + TH.gpu[1] + "% (1-minute average). Per-app GPU use is not available without root.";
    m.tip = "GPU " + (pct === null ? "unknown" : Math.round(pct) + "% busy") + (avg !== null ? ", 1-minute average " + Math.round(avg) + "%" : "") +
        (num(block.memory_mb) !== null ? "\nGPU memory in use " + fmtMB(block.memory_mb) : "") + "\n" + rule;
    if (num(block.renderer_percent) !== null) m.details.push(["Renderer · tiler", Math.round(block.renderer_percent) + "% · " + Math.round(num(block.tiler_percent) || 0) + "%"]);
    if (avg !== null) m.details.push(["1-minute average", Math.round(avg) + "%", m.state]);
    if (num(block.memory_mb) !== null) m.details.push(["GPU memory in use", fmtMB(block.memory_mb)]);
    if (RANK[m.state] >= RANK.warn) m.issues.push({state: m.state, chip: "GPU", title: "GPU " + Math.round(judged) + "%" + (avg !== null ? " for the last minute" : ""), cause: "per-app GPU use needs root", rule});
    return m;
}

function thermalMetric(block, battery, hist, genS, culprit) {
    const m = base("thermal", "Heat", block);
    if (!m.available) {
        m.tip = "Heat: unavailable" + (isObj(block) && block.reason ? " (" + block.reason + ")" : "");
        return unavailableDetails(m, block);
    }
    const pressure = block.pressure ? String(block.pressure) : null;
    const soc = num(block.soc_max_c);
    const pState = pressure === null ? "none" : pressure === "nominal" ? "ok" : pressure === "moderate" ? "warn" : "crit";
    const tState = levelOf(soc, TH.soc);
    m.state = worst(pState, tState);
    if (pState === "none" && tState === "none") m.state = "none";
    if (soc !== null) { m.value = String(Math.round(soc)); m.unit = "°"; m.bar = (soc - 30) / 80 * 100; m.mark = (TH.soc[0] - 30) / 80 * 100; m.barState = tState; }
    else { m.value = "–"; m.bar = 0; }
    m.right = pressure ? pressure : "";
    m.rightState = pState;
    m.spark = spark(hist, "soc", genS, {min: 30, max: 110, line: TH.soc[0], state: tState, fmt: v => Math.round(v) + "°C", what: "Hottest SoC sensor"});
    m.mini = soc !== null ? Math.round(soc) + "°" : pressure;
    const rule = "Heat: macOS thermal pressure nominal = OK, moderate = warning, heavy or worse = critical (macOS is slowing the chip). " +
        "Hottest SoC sensor: OK below " + TH.soc[0] + "°C, warning from " + TH.soc[0] + "°C, critical from " + TH.soc[1] + "°C.";
    m.tip = "Heat: thermal pressure " + (pressure || "unknown") + (soc !== null ? ", hottest SoC sensor " + soc.toFixed(1) + "°C" : ", SoC temperature unavailable" + (block.temp_reason ? " (" + block.temp_reason + ")" : "")) + "\n" + rule +
        "\nBar scale: 30 to 110 °C.";
    m.details.push(["Thermal pressure", pressure ? pressure + (pressure === "nominal" ? " (no throttling)" : " (macOS is limiting speed)") : "unavailable", pState]);
    if (soc !== null) m.details.push(["SoC hottest · average", soc.toFixed(1) + "°C · " + (num(block.soc_avg_c) !== null ? block.soc_avg_c.toFixed(1) + "°C" : "?") + (block.soc_sensors ? "  (" + block.soc_sensors + " sensors)" : ""), tState]);
    else m.details.push(["SoC temperature", "unavailable" + (block.temp_reason ? ": " + block.temp_reason : "")]);
    if (num(block.ssd_c) !== null) m.details.push(["SSD", block.ssd_c.toFixed(1) + "°C"]);
    if (isObj(battery) && num(battery.temperature_c) !== null) m.details.push(["Battery", battery.temperature_c.toFixed(1) + "°C"]);
    if (pState === "warn" || pState === "crit") m.issues.push({state: pState, chip: "Heat", title: "Thermal pressure " + pressure, cause: culprit || "macOS is limiting speed", rule});
    else if (tState === "warn" || tState === "crit") m.issues.push({state: tState, chip: "Heat", title: "Chip at " + Math.round(soc) + "°C", cause: culprit, rule});
    return m;
}

function diskMetric(block) {
    const m = base("disk", "Disk", block);
    if (!m.available) return unavailableDetails(m, block);
    const free = num(block.free_gb), total = num(block.total_gb);
    m.state = levelOf(free, TH.diskGB, true);
    m.value = free === null ? "–" : free >= 100 ? String(Math.round(free)) : free.toFixed(1); m.unit = "G";
    m.bar = num(block.used_percent); m.barState = m.state;
    m.mark = total ? clamp(100 - 100 * TH.diskGB[0] / total, 0, 100) : undefined;
    m.right = "free";
    m.rightState = m.state;
    m.mini = free === null ? null : (free >= 100 ? Math.round(free) : free.toFixed(1)) + "G";
    const rule = "Disk: OK with " + TH.diskGB[0] + " GB or more free, warning below " + TH.diskGB[0] + " GB, critical below " + TH.diskGB[1] + " GB (macOS needs room for swap and updates).";
    m.tip = "Disk " + (free === null ? "?" : free.toFixed(1)) + " GB free of " + (total === null ? "?" : total.toFixed(0)) + " GB" + (m.bar !== null ? " (" + Math.round(m.bar) + "% used)" : "") +
        "\nThe bar shows space used; the tick marks the " + TH.diskGB[0] + " GB-free line.\n" + rule;
    m.details.push(["Free", (free === null ? "?" : free.toFixed(1) + " GB") + " of " + (total === null ? "?" : total.toFixed(1) + " GB"), m.state]);
    if (block.path) m.details.push(["Volume", String(block.path)]);
    m.details.push(["Note", "purgeable space Finder counts as free is not included"]);
    if (RANK[m.state] >= RANK.warn) m.issues.push({state: m.state, chip: "Disk", title: "Disk " + free.toFixed(1) + " GB free", cause: total ? "of " + Math.round(total) + " GB" : null, rule});
    return m;
}

function batteryMetric(block, hist, genS, culprit) {
    const m = base("battery", "Battery", block);
    if (!m.available) return unavailableDetails(m, block);
    const pct = num(block.percent), onAC = !!block.on_ac, charging = !!block.charging;
    const chargeState = onAC || pct === null ? "ok" : pct <= TH.batt[1] ? "crit" : pct <= TH.batt[0] ? "warn" : "ok";
    const cap = num(block.max_capacity), condition = block.condition ? String(block.condition) : null;
    const healthState = (condition && !/^normal$/i.test(condition)) || (cap !== null && cap < TH.battCap) ? "warn" : "ok";
    const temp = num(block.temperature_c);
    const tempState = levelOf(temp, TH.battTemp);
    m.state = worst(chargeState, healthState, tempState === "none" ? "ok" : tempState);
    m.value = pct === null ? "–" : String(Math.round(pct)); m.unit = "%"; m.bar = pct; m.barState = chargeState;
    m.mark = onAC ? undefined : TH.batt[0];
    m.plugged = onAC;
    const mins = num(block.minutes_left), toFull = num(block.minutes_to_full);
    m.right = onAC ? (block.full || pct >= 100 ? "AC · full" : charging ? (toFull ? "full in " + fmtMin(toFull) : "charging") : "AC · held") : mins ? fmtMin(mins) + " left" : "on battery";
    m.rightState = chargeState;
    m.spark = spark(hist, "batt", genS, {min: 0, max: 100, line: onAC ? null : TH.batt[0], state: chargeState, fmt: v => Math.round(v) + "%", what: "Battery charge"});
    m.mini = pct === null ? null : Math.round(pct) + "%";
    const rule = "Battery: on AC = OK. On battery: warning at " + TH.batt[0] + "% or less, critical at " + TH.batt[1] + "% or less. " +
        "Condition other than Normal or maximum capacity below " + TH.battCap + "% = warning. Battery temperature: warning from " + TH.battTemp[0] + "°C, critical from " + TH.battTemp[1] + "°C.";
    const status = onAC ? (block.full ? "on AC, fully charged" : charging ? "on AC, charging" : "on AC, not charging (charge limit or optimised charging)") : "on battery";
    m.tip = "Battery " + (pct === null ? "?" : pct + "%") + ", " + status + (mins ? ", about " + fmtMin(mins) + " left" : "") +
        (num(block.power_w) !== null ? "\nSystem power draw " + block.power_w.toFixed(1) + " W" : "") + "\n" + rule;
    m.details.push(["Status", status + (mins ? " · " + fmtMin(mins) + " left" : toFull ? " · full in " + fmtMin(toFull) : ""), chargeState]);
    if (num(block.power_w) !== null) m.details.push(["Power draw", block.power_w.toFixed(1) + " W" + (onAC && block.adapter_w ? " from a " + block.adapter_w + " W adapter" : "")]);
    if (condition || cap !== null) m.details.push(["Condition", (condition || "?") + (cap !== null ? " · max capacity " + cap + "%" : ""), healthState]);
    if (num(block.cycle_count) !== null) m.details.push(["Cycles", block.cycle_count + (block.design_cycles ? " of " + block.design_cycles + " rated" : "")]);
    if (temp !== null) m.details.push(["Temperature", temp.toFixed(1) + "°C", tempState]);
    if (block.power_mode) m.details.push(["Energy mode", String(block.power_mode)]);
    if (RANK[chargeState] >= RANK.warn) m.issues.push({state: chargeState, chip: "Battery", title: "Battery " + Math.round(pct) + "%", cause: (mins ? "about " + fmtMin(mins) + " left" : "on battery") + (culprit ? " · busiest: " + culprit : ""), rule});
    if (healthState === "warn") m.issues.push({state: "warn", chip: "Battery", title: "Battery " + (condition && !/^normal$/i.test(condition) ? condition.toLowerCase() : "worn"), cause: cap !== null ? "max capacity " + cap + "%" : null, rule});
    if (RANK[tempState] >= RANK.warn) m.issues.push({state: tempState, chip: "Battery", title: "Battery at " + temp.toFixed(0) + "°C", cause: onAC && charging ? "while charging" : null, rule});
    return m;
}

function networkMetric(block, hist, genS) {
    const m = base("network", "Network", block);
    m.state = m.available ? "info" : "none";
    if (!m.available) return unavailableDetails(m, block);
    const rx = num(block.rx_bps), tx = num(block.tx_bps);
    const wide = el("span", "hp-net");
    const part = (arrow, value, label) => {
        const node = el("span", "hp-net-part");
        node.appendChild(icon(arrow));
        node.appendChild(el("span", "hp-net-v", value === null ? "–" : fmtRate(value)));
        node.appendChild(el("span", "hp-sr", label));
        return node;
    };
    wide.appendChild(part("down", rx, " received"));
    wide.appendChild(part("up", tx, " sent"));
    m.wide = wide;
    const both = (hist.rx || []).map((v, i) => v === null || v === undefined ? null : v + ((hist.tx || [])[i] || 0));
    const peak = Math.max(1, ...both.filter(v => v !== null));
    m.spark = spark(Object.assign({}, hist, {net: both}), "net", genS, {min: 0, max: peak, state: "info", fmt: v => fmtRate(v), what: "Network in + out"});
    m.right = null; // the rates take the bar, value and spark columns; the spark moves to the right column
    m.tip = "Network: " + (rx === null ? "rates appear after the second collector run" : fmtRate(rx) + " in, " + fmtRate(tx) + " out") +
        (Array.isArray(block.interfaces) && block.interfaces.length ? " (" + block.interfaces.join(", ") + ")" : "") + "\nInformation only, no thresholds. Averaged over the last 15 s.";
    m.details.push(["Received · sent", (rx === null ? "–" : fmtRate(rx)) + " · " + (tx === null ? "–" : fmtRate(tx))]);
    if (Array.isArray(block.interfaces)) m.details.push(["Interfaces", block.interfaces.join(", ") || "none active"]);
    m.details.push(["Peak, last 30 min", fmtRate(peak === 1 ? 0 : peak)]);
    return m;
}

function appName(app) { return String(app.name || "?") + (num(app.count) > 1 ? " ×" + app.count : ""); }

function issueLine(className, issue, key) {
    const line = keyed("div", className + " hp-issue-" + issue.state, key);
    line.appendChild(el("span", "hp-shape hp-" + issue.state));
    const text = el("span", "hp-issue-text");
    text.appendChild(el("span", "hp-issue-title", issue.title));
    if (issue.cause) text.appendChild(el("span", "hp-issue-cause", " · " + issue.cause));
    line.appendChild(text);
    line.title = (issue.state === "crit" ? "Critical: " : "Warning: ") + issue.title + (issue.cause ? " · " + issue.cause : "") + "\n" + issue.rule;
    return line;
}

// ---- history + sparkline ------------------------------------------------------

function historyOf(h) {
    if (!isObj(h) || !Array.isArray(h.t)) return {t: []};
    const out = {t: h.t.map(num)};
    for (const key of Object.keys(h)) if (key !== "t" && Array.isArray(h[key])) out[key] = h[key].map(num);
    return out;
}

// Mean of the samples from the last ~minute (judging CPU/GPU on this avoids flagging one spike).
function recentAvg(hist, key, genS) {
    const values = hist[key] || [];
    const picked = [];
    hist.t.forEach((t, i) => { if (t !== null && genS - t <= 65 && values[i] !== null && values[i] !== undefined) picked.push(values[i]); });
    return picked.length >= 2 ? picked.reduce((a, b) => a + b, 0) / picked.length : null;
}

// Trend on a time axis covering the history held (1 to 30 minutes): soft area, a faint threshold line,
// a dot at the latest value. Gaps longer than a minute (the Mac slept, the collector stopped) break the
// line instead of bridging it.
function spark(hist, key, genS, opt) {
    const svg = svgEl("svg", {class: "hp-spark", viewBox: "0 0 44 16", preserveAspectRatio: "none"});
    const y = v => (14.5 - (clamp(v, opt.min, opt.max) - opt.min) / (opt.max - opt.min) * 12.5).toFixed(2);
    const held = hist.t.filter(t => t !== null && genS - t <= SPAN_S && t <= genS + 30);
    const span = clamp(held.length ? genS - Math.min(...held) : SPAN_S, 60, SPAN_S);
    const x = t => (1 + 42 * clamp((t - (genS - span)) / span, 0, 1)).toFixed(2);
    if (opt.line !== null && opt.line !== undefined) svg.appendChild(svgEl("line", {class: "hp-spark-th", x1: 0, x2: 44, y1: y(opt.line), y2: y(opt.line)}));
    const values = hist[key] || [];
    const segs = [];
    let seg = null, prevT = null, last = null;
    hist.t.forEach((t, i) => {
        const v = values[i];
        if (t === null || genS - t > SPAN_S || t > genS + 30) return;
        if (v === null || v === undefined) { seg = null; prevT = t; return; }
        if (!seg || (prevT !== null && t - prevT > 60)) segs.push(seg = []);
        seg.push([x(t), y(v)]);
        prevT = t; last = v;
    });
    const all = [].concat(...segs);
    const title = svgEl("title");
    if (all.length > 1) {
        for (const s of segs) {
            if (s.length < 2) { svg.appendChild(svgEl("circle", {class: "hp-spark-pt", cx: s[0][0], cy: s[0][1], r: 0.9})); continue; }
            const pts = s.map(p => p.join(",")).join(" ");
            svg.appendChild(svgEl("polygon", {class: "hp-spark-area", points: s[0][0] + ",16 " + pts + " " + s[s.length - 1][0] + ",16"}));
            svg.appendChild(svgEl("polyline", {class: "hp-spark-line", points: pts}));
        }
        const end = all[all.length - 1];
        svg.appendChild(svgEl("circle", {class: "hp-spark-end hp-" + opt.state, cx: end[0], cy: end[1], r: 1.7}));
        const vals = values.filter((v, i) => v !== null && v !== undefined && hist.t[i] !== null && genS - hist.t[i] <= SPAN_S);
        const minutes = Math.max(1, Math.round(span / 60));
        title.textContent = opt.what + " over the last " + minutes + " min (one point every 15 s; keeps up to 30 min).\n" +
            "Now " + opt.fmt(last) + ", peak " + opt.fmt(Math.max(...vals)) + ", low " + opt.fmt(Math.min(...vals)) + "." +
            (opt.line !== null && opt.line !== undefined ? "\nFaint line: warning threshold " + opt.fmt(opt.line) + "." : "") +
            (segs.length > 1 ? "\nBreaks in the line are gaps in the data (sleep or the collector paused)." : "");
    } else {
        svg.classList.add("hp-spark-empty");
        svg.appendChild(svgEl("line", {class: "hp-spark-none", x1: 1, x2: 43, y1: 14.5, y2: 14.5}));
        title.textContent = "Not enough history yet for a trend (needs two collector runs).";
    }
    svg.appendChild(title);
    return svg;
}

// ---- icons --------------------------------------------------------------------

const ICONS = {
    pulse: [["path", {d: "M1 7.5h2.6l1.7-4.2 2.7 7.4 1.8-3.2H13"}]],
    chevron: [["path", {d: "M3.5 8.75 7 5.25l3.5 3.5"}]],
    caret: [["path", {d: "M5.25 3.5 8.75 7l-3.5 3.5"}]],
    refresh: [["path", {d: "M11.6 7.6A4.6 4.6 0 1 1 10.3 3.4"}], ["path", {d: "M11 1.4v2.8H8.2"}]],
    clock: [["circle", {cx: 7, cy: 7, r: 5.3}], ["path", {d: "M7 4.2V7l1.9 1.3"}]],
    error: [["path", {d: "M7 1.6 12.8 12H1.2Z"}], ["path", {d: "M7 5.6v2.6"}], ["path", {d: "M7 10.1v.1"}]],
    plug: [["path", {d: "M7.8 1.5 4.2 7.6h3l-1 4.9 3.6-6.1h-3z"}]],
    down: [["path", {d: "M7 2.5v9"}], ["path", {d: "M3.5 8 7 11.5 10.5 8"}]],
    up: [["path", {d: "M7 11.5v-9"}], ["path", {d: "M3.5 6 7 2.5 10.5 6"}]],
    dock: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M8.8 2.3v9.4"}], ["path", {d: "M4.2 7h2.8"}], ["path", {d: "M5.8 5.6 7.2 7 5.8 8.4"}]],
    float: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M8.8 2.3v9.4"}], ["path", {d: "M7.2 7H4.4"}], ["path", {d: "M5.8 5.6 4.4 7l1.4 1.4"}]],
    split: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M7 2.3v9.4"}]],
    stack: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M1.8 8.4h10.4"}]],
};

// Small decorative inline icon (14x14, stroked with currentColor).
function icon(name) {
    const svg = svgEl("svg", {class: "hp-icon hp-icon-" + name, viewBox: "0 0 14 14", "aria-hidden": "true", focusable: "false"});
    for (const [tag, attrs] of ICONS[name]) svg.appendChild(svgEl(tag, attrs));
    return svg;
}

function svgEl(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const name in attrs || {}) node.setAttribute(name, String(attrs[name]));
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

function foldButton(tag, className, key, folded) {
    const node = el(tag, className);
    node.setAttribute("role", "button");
    node.setAttribute("tabindex", "0");
    node.setAttribute("data-act", "fold");
    node.setAttribute("data-fold", key);
    node.setAttribute("aria-expanded", String(!folded));
    return node;
}

// Updates `live` in place to match `next`, reusing existing nodes so scroll position, hover,
// focus and open tooltips survive the 5-second refresh, and only changed values touch the DOM.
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

// ---- number and time helpers --------------------------------------------------------

function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }

function num(v) { return typeof v === "number" && isFinite(v) ? v : null; }

function clamp(value, low, high) { return Math.max(low, Math.min(high, value)); }

// Sets a CSS variable only when it changes, so an unchanged re-render writes nothing to the DOM.
function setVar(node, name, value) { if (node.style.getPropertyValue(name) !== value) node.style.setProperty(name, value); }

function fmtMB(mb, short) {
    mb = num(mb);
    if (mb === null) return "?";
    if (mb >= 1024) return (mb / 1024).toFixed(mb >= 102400 ? 0 : 1) + (short ? "G" : " GB");
    return Math.round(mb) + (short ? "M" : " MB");
}

function fmtPct(v) { v = num(v) || 0; return (v >= 10 ? Math.round(v) : v.toFixed(1)) + "%"; }

function fmtRate(bps) {
    bps = num(bps) || 0;
    if (bps < 1000) return Math.round(bps) + " B/s";
    if (bps < 1e6) return (bps < 1e5 ? (bps / 1e3).toFixed(1) : Math.round(bps / 1e3)) + " KB/s";
    return (bps / 1e6).toFixed(1) + " MB/s";
}

function fmtRateMB(v) { v = num(v); return v === null ? "–" : v < 0.1 ? (v * 1024).toFixed(0) + " KB/s" : v.toFixed(1) + " MB/s"; }

function fmtMin(minutes) {
    minutes = Math.round(minutes);
    const h = Math.floor(minutes / 60), m = minutes % 60;
    return h ? h + "h " + m + "m" : m + "m";
}

function fmtUptime(seconds) {
    const minutes = Math.floor(seconds / 60), days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60);
    if (days) return days + "d " + hours + "h";
    if (hours) return hours + "h " + (minutes % 60) + "m";
    return (minutes % 60) + "m";
}

// Bucketed so the footer text changes rarely: "just now" while the collector keeps up.
function ageText(s) {
    if (s === null) return "at unknown time";
    if (s < 20) return "just now";
    if (s < 60) return Math.floor(s / 10) * 10 + " s ago";
    return ago(s);
}

function ago(s) {
    if (s === null) return "at an unknown time";
    if (s < 60) return s + " s ago";
    const minutes = Math.floor(s / 60);
    if (minutes < 60) return minutes + " min ago";
    if (minutes < 2880) return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m ago";
    return Math.floor(minutes / 1440) + " days ago";
}

function clock(time) {
    if (isNaN(time)) return "unknown time";
    return new Date(time).toLocaleTimeString([], {hour: "numeric", minute: "2-digit"});
}

function longTime(time) {
    return new Date(time).toLocaleString([], {weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", second: "2-digit"});
}

const CSS = `
/* Every rule is scoped under .hp-root (most as ".hp-root .x") so nothing leaks out and so the
   reset below outranks Discord's and the theme's global button / scrollbar styles.
   Same glass, accent line, type and status shapes as UsagePanel (.up-root), so the two read as a pair. */
.hp-root {
  --hp-text: #ecf0f3; --hp-text-2: #b3bcc5; --hp-text-3: #838e99; --hp-line: rgba(255, 255, 255, 0.075);
  --hp-accent: var(--main-color, #2a9d8f); --hp-accent-hi: color-mix(in srgb, var(--hp-accent) 72%, white);
  --hp-green: #3fcf8e; --hp-green-t: #7fe0b3; --hp-amber: #f3b23e; --hp-amber-t: #f7cb7c;
  --hp-red: #f2565c; --hp-red-t: #f78a8e; --hp-grey: #5d6670; --hp-info: #86a9c9;
  position: fixed; z-index: 2147483000; width: 330px; display: flex; flex-direction: column; overflow: hidden;
  box-sizing: border-box; color: var(--hp-text); user-select: none; -webkit-font-smoothing: antialiased;
  font: 12px/1.35 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-variant-numeric: tabular-nums; letter-spacing: 0; text-align: left;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.94), rgba(10, 13, 17, 0.94));
  border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 12px;
  box-shadow: 0 18px 44px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05); }
.hp-root::before { content: ""; position: absolute; top: 0; left: 14px; right: 14px; height: 1px; pointer-events: none; z-index: 1;
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--hp-accent) 80%, white 10%) 30%, rgba(124, 104, 230, 0.5) 72%, transparent); }
.hp-root.hp-has-warn::before { background: linear-gradient(90deg, transparent, rgba(243, 178, 62, 0.8) 30%, rgba(243, 178, 62, 0.35) 72%, transparent); }
.hp-root.hp-has-crit::before { background: linear-gradient(90deg, transparent, rgba(242, 86, 92, 0.85) 30%, rgba(242, 86, 92, 0.35) 72%, transparent); }
.hp-root *, .hp-root *::before, .hp-root *::after { box-sizing: border-box; }
.hp-root.hp-dragging { opacity: 0.9; }
.hp-root button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
  font: inherit; color: inherit; -webkit-tap-highlight-color: transparent; }
.hp-root [role="button"] { cursor: pointer; }
.hp-root svg { display: block; flex: none; overflow: visible; }
.hp-root .hp-icon { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.hp-root .hp-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* header */
.hp-root .hp-header { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 7px 8px 12px; cursor: grab;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015)); border-bottom: 1px solid var(--hp-line); }
.hp-root.hp-dragging .hp-header { cursor: grabbing; }
.hp-root .hp-title { flex: none; display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 13px; letter-spacing: 0.01em; }
.hp-root .hp-icon-pulse { width: 14px; height: 14px; stroke: var(--hp-accent-hi); stroke-width: 1.8; }
.hp-root .hp-summary { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; margin-left: auto; min-width: 0; }
.hp-root .hp-chip { display: block; height: 20px; line-height: 20px; padding: 0 7px 0 6px; border-radius: 10px;
  font-size: 10.5px; font-weight: 600; white-space: nowrap; cursor: help; color: var(--hp-text-2);
  background: rgba(255, 255, 255, 0.07); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1); }
.hp-root .hp-chip.hp-ok { color: var(--hp-green-t); background: rgba(63, 207, 142, 0.12); box-shadow: inset 0 0 0 1px rgba(63, 207, 142, 0.3); }
.hp-root .hp-chip.hp-warn { color: var(--hp-amber-t); background: rgba(243, 178, 62, 0.12); box-shadow: inset 0 0 0 1px rgba(243, 178, 62, 0.32); }
.hp-root .hp-chip.hp-crit { color: var(--hp-red-t); background: rgba(242, 86, 92, 0.13); box-shadow: inset 0 0 0 1px rgba(242, 86, 92, 0.34); }
.hp-root .hp-chip.hp-stale-chip { display: flex; align-items: center; justify-content: center; width: 19px; height: 19px; padding: 0; margin: -3px 0; color: var(--hp-amber-t);
  background: none; box-shadow: none; border: 1px dashed rgba(243, 178, 62, 0.7); }
.hp-root .hp-stale-chip .hp-icon { width: 12px; height: 12px; }
.hp-root.hp-stale::before { background: linear-gradient(90deg, transparent, rgba(243, 178, 62, 0.8) 30%, rgba(243, 178, 62, 0.35) 72%, transparent); }

/* status shapes: ok = circle, warning = triangle, critical = square with a bar, unavailable = ring, info = small diamond.
   Shape carries the meaning as well as colour, for red-green colour-blind viewers. */
.hp-root .hp-dot, .hp-root .hp-shape { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--hp-grey); }
.hp-root .hp-shape { display: inline-block; width: 7px; height: 7px; margin-right: 4px; vertical-align: 0; }
.hp-root .hp-dot.hp-ok, .hp-root .hp-shape.hp-ok { background: var(--hp-green); }
.hp-root .hp-dot.hp-warn, .hp-root .hp-shape.hp-warn { width: 10px; height: 9px; margin: -1px -1px 0; border-radius: 0; background: var(--hp-amber);
  clip-path: polygon(50% 0, 100% 100%, 0 100%); }
.hp-root .hp-shape.hp-warn { width: 9px; height: 8px; margin: 0 3px 0 -1px; }
.hp-root .hp-dot.hp-crit, .hp-root .hp-shape.hp-crit { border-radius: 2px;
  background: linear-gradient(#fff, #fff) center / 60% 2px no-repeat, var(--hp-red); }
.hp-root .hp-dot.hp-none, .hp-root .hp-shape.hp-none { background: none; box-shadow: inset 0 0 0 1.5px var(--hp-grey); }
.hp-root .hp-dot.hp-info, .hp-root .hp-shape.hp-info { width: 7px; height: 7px; margin: 0 0.5px; border-radius: 1px; transform: rotate(45deg); background: var(--hp-info); opacity: 0.8; }

.hp-root .hp-toggle, .hp-root .hp-mode { flex: none; width: 22px; height: 22px; border-radius: 7px; color: var(--hp-text-3); }
.hp-root .hp-mode.hp-mode-on { color: var(--hp-accent-hi); }
.hp-root .hp-toggle .hp-icon { transition: transform 160ms ease; }
.hp-root.hp-collapsed .hp-toggle .hp-icon { transform: rotate(180deg); }
.hp-root.hp-attached { position: relative !important; left: auto !important; top: auto !important; right: auto !important;
  width: auto !important; max-width: none !important; max-height: none !important; z-index: auto !important; }
.hp-root.hp-attached .hp-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; max-height: none; }
.hp-root.hp-attached .hp-grip { display: none !important; }
.hp-root.dk-tab > :not(.hp-header) { display: none !important; }
.hp-root.dk-tab .hp-header { height: 36px; padding: 0 7px 0 12px; border-bottom: 0; cursor: pointer; }
.hp-root.dk-tab:hover .hp-header { background: linear-gradient(180deg, rgba(255, 255, 255, 0.09), rgba(255, 255, 255, 0.035)); }
.hp-root.dk-tab .hp-summary { flex-wrap: nowrap; min-width: 0; overflow: hidden; }
.hp-root.dk-tab .hp-chip { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* banners and the alert box */
.hp-root .hp-banner, .hp-root .hp-alerts { flex: none; margin: 8px 10px 0; border-radius: 8px; font-size: 11px; line-height: 1.4; border: 1px solid; border-left-width: 3px; }
.hp-root .hp-banner { display: flex; align-items: flex-start; gap: 7px; padding: 6px 9px 7px 8px; }
.hp-root .hp-banner .hp-icon { width: 13px; height: 13px; margin-top: 1px; }
.hp-root .hp-banner-warn, .hp-root .hp-alerts-warn { color: var(--hp-amber-t); background: rgba(243, 178, 62, 0.09); border-color: rgba(243, 178, 62, 0.28) rgba(243, 178, 62, 0.28) rgba(243, 178, 62, 0.28) var(--hp-amber); }
.hp-root .hp-banner-bad, .hp-root .hp-alerts-crit { color: var(--hp-red-t); background: rgba(242, 86, 92, 0.1); border-color: rgba(242, 86, 92, 0.3) rgba(242, 86, 92, 0.3) rgba(242, 86, 92, 0.3) var(--hp-red); }
.hp-root .hp-alerts { padding: 4px 9px 5px 8px; display: flex; flex-direction: column; }
.hp-root .hp-alert, .hp-root .hp-mini-issue { display: flex; align-items: center; gap: 3px; min-width: 0; line-height: 19px; cursor: help; }
.hp-root .hp-issue-text { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hp-root .hp-issue-title { font-weight: 700; }
.hp-root .hp-issue-warn .hp-issue-title { color: var(--hp-amber-t); }
.hp-root .hp-issue-crit .hp-issue-title { color: var(--hp-red-t); }
.hp-root .hp-issue-cause { color: var(--hp-text-2); }

/* body + scrollbar (the standard properties make Chromium ignore any global ::-webkit-scrollbar theme rules) */
.hp-root .hp-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 6px 6px 8px 8px;
  scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.16) transparent; }
.hp-root.hp-stale .hp-body { opacity: 0.72; }

/* metric rows */
.hp-root .hp-metric { border-radius: 8px; }
.hp-root .hp-metric.hp-open { margin: 2px 0; padding-bottom: 4px; background: rgba(255, 255, 255, 0.03); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.035); }
.hp-root .hp-mrow { display: grid; grid-template-columns: 10px 54px minmax(30px, 1fr) 40px 44px 58px; align-items: center; gap: 6px;
  height: 26px; padding: 0 7px; border-radius: 7px; }
.hp-root .hp-label { font-weight: 600; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hp-root .hp-bar { position: relative; height: 5px; border-radius: 3px; background: rgba(255, 255, 255, 0.085); }
.hp-root .hp-bar::after { content: ""; position: absolute; left: var(--hp-mark, 80%); top: -2px; bottom: -2px; width: 1px; border-radius: 1px; background: rgba(255, 255, 255, 0.3); }
.hp-root .hp-bar.hp-bar-nomark::after { display: none; }
.hp-root .hp-fill { display: block; height: 100%; border-radius: 3px; background: var(--hp-grey); transition: width 180ms ease-out; }
.hp-root .hp-fill:not(.hp-zero) { min-width: 3px; }
.hp-root .hp-fill.hp-ok { background: linear-gradient(90deg, #2fb57a, var(--hp-green)); }
.hp-root .hp-fill.hp-warn { background: linear-gradient(90deg, #e0992a, var(--hp-amber)); }
.hp-root .hp-fill.hp-crit { background: var(--hp-red) repeating-linear-gradient(-45deg, rgba(0, 0, 0, 0.3) 0 2px, transparent 2px 4.5px); }
.hp-root .hp-value { text-align: right; font-size: 12px; font-weight: 600; color: var(--hp-text); white-space: nowrap; }
.hp-root .hp-unit { margin-left: 1px; font-size: 9.5px; font-weight: 500; color: var(--hp-text-3); }
.hp-root .hp-right { grid-column: 6; text-align: right; font-size: 11px; color: var(--hp-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hp-root .hp-na { grid-column: 3 / 5; font-size: 11px; font-style: italic; color: var(--hp-text-3); }
.hp-root .hp-mrow-network .hp-spark { grid-column: 6; justify-self: end; }
.hp-root .hp-net { grid-column: 3 / 6; display: flex; gap: 12px; justify-content: flex-start; font-size: 11.5px; color: var(--hp-text-2); white-space: nowrap; overflow: hidden; }
.hp-root .hp-net-part { display: inline-flex; align-items: center; gap: 2px; }
.hp-root .hp-net-part .hp-icon { width: 10px; height: 10px; stroke-width: 1.8; color: var(--hp-text-3); }
.hp-root .hp-net-v { font-weight: 600; color: var(--hp-text); }
.hp-root .hp-spark-gap { width: 44px; }
.hp-root .hp-detail { display: flex; justify-content: space-between; gap: 10px; padding: 0 9px 0 31px; font-size: 11px; line-height: 18px; }
.hp-root .hp-dk { flex: none; color: var(--hp-text-3); white-space: nowrap; }
.hp-root .hp-dv { min-width: 0; color: var(--hp-text-2); text-align: right; overflow-wrap: anywhere; user-select: text; }

/* sparkline */
.hp-root .hp-spark { width: 44px; height: 16px; }
.hp-root .hp-spark-area { fill: rgba(127, 163, 196, 0.11); stroke: none; }
.hp-root .hp-spark-line { fill: none; stroke: #86a9c9; stroke-width: 1.25; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.hp-root .hp-spark-th { stroke: rgba(243, 178, 62, 0.25); stroke-width: 1; vector-effect: non-scaling-stroke; }
.hp-root .hp-spark-none { stroke: rgba(255, 255, 255, 0.12); stroke-width: 1; stroke-dasharray: 2 2; vector-effect: non-scaling-stroke; }
.hp-root .hp-spark-pt { fill: #86a9c9; }
.hp-root .hp-spark-end { fill: #86a9c9; stroke: #0d1116; stroke-width: 1; vector-effect: non-scaling-stroke; }
.hp-root .hp-spark-end.hp-ok { fill: var(--hp-green); }
.hp-root .hp-spark-end.hp-warn { fill: var(--hp-amber); }
.hp-root .hp-spark-end.hp-crit { fill: var(--hp-red); }

/* Top apps */
.hp-root .hp-section { display: flex; align-items: center; gap: 6px; margin: 10px 0 3px; padding: 0 2px 0 0; line-height: 16px; }
.hp-root .hp-sec-fold { display: inline-flex; align-items: center; gap: 6px; padding: 2px 4px; border-radius: 5px;
  font-size: 10px; font-weight: 700; letter-spacing: 0.09em; text-transform: uppercase; color: var(--hp-accent-hi); }
.hp-root .hp-caret { width: 10px; height: 10px; display: inline-flex; margin-left: -1px; }
.hp-root .hp-caret .hp-icon { width: 10px; height: 10px; stroke-width: 2; transition: transform 150ms ease; }
.hp-root .hp-sec-fold[aria-expanded="true"] .hp-caret .hp-icon { transform: rotate(90deg); }
.hp-root .hp-rule { flex: 1; height: 1px; margin-left: 2px; background: linear-gradient(90deg, rgba(255, 255, 255, 0.1), transparent); }
.hp-root .hp-seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: rgba(0, 0, 0, 0.3); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.07); }
.hp-root .hp-seg-btn { height: 18px; padding: 0 8px; border-radius: 6px; font-size: 10.5px; font-weight: 500; color: var(--hp-text-3); }
.hp-root .hp-seg-btn.hp-on { color: #fff; font-weight: 600;
  background: linear-gradient(180deg, color-mix(in srgb, var(--hp-accent) 62%, transparent), color-mix(in srgb, var(--hp-accent) 42%, transparent));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--hp-accent-hi) 50%, transparent), 0 1px 3px rgba(0, 0, 0, 0.45); }
.hp-root .hp-app { display: grid; grid-template-columns: minmax(0, 1fr) 54px 46px 42px; align-items: center; gap: 7px; height: 21px; padding: 0 7px 0 10px;
  border-radius: 6px; color: var(--hp-text-2); }
.hp-root .hp-app-name { display: flex; align-items: baseline; gap: 4px; min-width: 0; }
.hp-root .hp-app-n { min-width: 0; color: var(--hp-text); font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hp-root .hp-app-count { flex: none; font-size: 10px; color: var(--hp-text-3); }
.hp-root .hp-app-bar { height: 4px; border-radius: 2px; background: rgba(255, 255, 255, 0.07); }
.hp-root .hp-app-fill { display: block; height: 100%; border-radius: 2px; background: color-mix(in srgb, var(--hp-accent-hi) 80%, transparent); transition: width 180ms ease-out; }
.hp-root .hp-app-fill:not(.hp-zero) { min-width: 2px; }
.hp-root .hp-app-v { text-align: right; font-weight: 600; color: var(--hp-text); white-space: nowrap; }
.hp-root .hp-app-v2 { text-align: right; font-size: 10.5px; color: var(--hp-text-3); white-space: nowrap; }
.hp-root .hp-app-none { padding: 4px 10px; font-size: 11px; font-style: italic; color: var(--hp-text-3); }

/* text helpers */
.hp-root .hp-crit-text { color: var(--hp-red-t) !important; }
.hp-root .hp-warn-text { color: var(--hp-amber-t) !important; }
.hp-root .hp-muted { color: var(--hp-text-3); }

/* footer */
.hp-root .hp-footer { flex: none; display: flex; align-items: center; gap: 6px; padding: 4px 24px 4px 12px;
  font-size: 10.5px; color: var(--hp-text-3); border-top: 1px solid var(--hp-line); background: rgba(0, 0, 0, 0.14); }
.hp-root .hp-uptime { margin-left: auto; cursor: help; }
.hp-root .hp-refresh { width: 22px; height: 22px; border-radius: 6px; color: var(--hp-text-3); }
.hp-root .hp-updated + .hp-refresh { margin-left: auto; }
.hp-root .hp-refresh .hp-icon { width: 12px; height: 12px; stroke-width: 1.7; transition: transform 180ms ease; }
.hp-root .hp-refresh:active .hp-icon { transform: rotate(-120deg); }

/* empty / error states */
.hp-root .hp-empty { padding: 14px 6px 10px; color: var(--hp-text-3); display: flex; flex-direction: column; gap: 4px; }
.hp-root .hp-empty-title { color: var(--hp-text); font-weight: 600; font-size: 12.5px; margin-bottom: 2px; }
.hp-root .hp-path { font-family: var(--code-font, ui-monospace, Menlo, monospace); font-size: 10px; color: var(--hp-text-2); word-break: break-all;
  user-select: text; padding: 5px 7px; border-radius: 6px; background: rgba(0, 0, 0, 0.32); border: 1px solid var(--hp-line); }

/* collapsed: one 32 px round button docked in Discord's server header, the same design as UsagePanel's. The ring colour (with a soft static glow)
   gives the worst state; a shape badge on the edge repeats it for colour-blind viewers. */
.hp-root.hp-collapsed { width: 32px; height: 32px; min-width: 0; overflow: visible; background: none; border: 0; border-radius: 50%; box-shadow: none; }
.hp-root.hp-collapsed::before { display: none; }
/* sidebar hidden: the circle sits in the title bar at 24 px. Only the round button is drawn smaller, so its hover
   card keeps its full size (scaling the whole panel shrank the card too). */
html[data-cv-nosidebar] .hp-root.hp-collapsed { transform: none !important; width: 24px; height: 24px; -webkit-app-region: no-drag; }
html[data-cv-nosidebar] .hp-root.hp-collapsed .hp-orb { transform: scale(0.75); transform-origin: top left; }
.hp-root { transform-origin: top right; }
.hp-root .hp-orb { position: absolute; inset: 0; width: 32px; height: 32px; border-radius: 50%; color: var(--hp-accent-hi); cursor: pointer;
  --hp-ring: rgba(130, 141, 152, 0.55); --hp-glow: transparent;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.94), rgba(10, 13, 17, 0.94)); border: 1.5px solid var(--hp-ring);
  box-shadow: 0 0 10px -1px var(--hp-glow), 0 6px 16px -6px rgba(0, 0, 0, 0.7), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  transition: border-color 160ms ease, box-shadow 160ms ease, background-color 120ms ease; animation: hp-orb-in 140ms ease-out; }
.hp-root .hp-orb-green { --hp-ring: rgba(63, 207, 142, 0.85); --hp-glow: rgba(63, 207, 142, 0.3); }
.hp-root .hp-orb-amber { --hp-ring: rgba(243, 178, 62, 0.9); --hp-glow: rgba(243, 178, 62, 0.4); }
.hp-root .hp-orb-red { --hp-ring: rgba(242, 86, 92, 0.95); --hp-glow: rgba(242, 86, 92, 0.55); }
.hp-root .hp-orb-grey { --hp-ring: rgba(130, 141, 152, 0.55); --hp-glow: transparent; }
.hp-root .hp-orb:hover { background: linear-gradient(180deg, rgba(29, 37, 45, 0.96), rgba(15, 19, 24, 0.96)); }
.hp-root .hp-orb .hp-icon-pulse { width: 15px; height: 15px; stroke-width: 1.8; }
.hp-root .hp-orb:focus-visible { outline: 2px solid var(--hp-accent-hi); outline-offset: 2px; }
.hp-root .hp-orb-badge { position: absolute; top: -3px; right: -3px; width: 12px; height: 12px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
  background: #0b0f13; box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.16); }
.hp-root .hp-orb-badge::before { content: ""; display: block; }
.hp-root .hp-orb-badge-amber::before { width: 7px; height: 6px; margin-top: -1px; background: var(--hp-amber); clip-path: polygon(50% 0, 100% 100%, 0 100%); }
.hp-root .hp-orb-badge-red::before { width: 6px; height: 6px; border-radius: 1.5px; background: linear-gradient(#fff, #fff) center / 66% 1.25px no-repeat, var(--hp-red); }
.hp-root .hp-orb-badge-grey::before { width: 5px; height: 5px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--hp-text-3); }
.hp-root .hp-orb-badge-stale { color: var(--hp-amber-t); box-shadow: 0 0 0 1px rgba(243, 178, 62, 0.7); }
.hp-root .hp-orb-badge-stale::before { display: none; }
.hp-root .hp-orb-badge .hp-icon { width: 8px; height: 8px; stroke-width: 2; }
@keyframes hp-orb-in { from { opacity: 0; transform: scale(0.7); } }

/* hover / focus card beside the circle; never takes the pointer, so clicks and drags go to the circle */
.hp-root .hp-card { position: absolute; left: var(--hp-card-x, -150px); top: var(--hp-card-y, 40px); width: max-content; max-width: min(360px, calc(100vw - 16px));
  max-height: calc(100vh - 16px); overflow: hidden; pointer-events: none; visibility: hidden; opacity: 0; transform: translateY(-4px);
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.96), rgba(10, 13, 17, 0.96)); border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 10px;
  box-shadow: 0 14px 36px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s linear 120ms; }
.hp-root.hp-card-above .hp-card { transform: translateY(4px); }
.hp-root .hp-orb:hover ~ .hp-card, .hp-root .hp-orb:focus-visible ~ .hp-card { visibility: visible; opacity: 1; transform: none;
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s; }
.hp-root .hp-card-head { display: flex; align-items: center; gap: 10px; padding: 7px 10px 7px 11px; border-bottom: 1px solid var(--hp-line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015)); }
.hp-root .hp-card .hp-chip, .hp-root .hp-card .hp-cell, .hp-root .hp-card .hp-mini-issue { cursor: default; }
.hp-root .hp-card .hp-summary { flex-wrap: nowrap; }
.hp-root .hp-card .hp-mini { padding: 6px 11px 8px; }

.hp-root .hp-mini { padding: 7px 12px 9px; display: flex; flex-direction: column; gap: 3px; }
.hp-root .hp-mini-strip { display: flex; align-items: center; gap: 12px; }
.hp-root .hp-cell { display: inline-flex; align-items: center; gap: 0; white-space: nowrap; cursor: help; }
.hp-root .hp-cell .hp-shape { margin-right: 5px; }
.hp-root .hp-cell .hp-shape.hp-warn { margin-right: 4px; }
.hp-root .hp-cell-label { font-size: 9.5px; font-weight: 700; letter-spacing: 0.08em; color: var(--hp-text-3); margin-right: 4px; }
.hp-root .hp-cell-value { font-size: 12px; font-weight: 600; color: var(--hp-text); }
.hp-root .hp-cell .hp-icon-plug { width: 11px; height: 11px; margin-left: 1px; stroke: none; fill: var(--hp-text-3); }
.hp-root .hp-mini-issue { font-size: 11.5px; }
.hp-root .hp-mini-line { font-size: 11.5px; line-height: 18px; }

/* resize grip: a small triangle of dots */
.hp-root .hp-grip { position: absolute; right: 0; bottom: 0; width: 18px; height: 18px; cursor: nwse-resize; color: rgba(255, 255, 255, 0.26); }
.hp-root .hp-grip::before { content: ""; position: absolute; right: 4px; bottom: 4px; width: 2px; height: 2px; border-radius: 1px; background: currentColor;
  box-shadow: -4px 0 0 currentColor, 0 -4px 0 currentColor, -8px 0 0 currentColor, -4px -4px 0 currentColor, 0 -8px 0 currentColor; }
.hp-root .hp-grip:hover { color: var(--hp-accent-hi); }

/* hover / pressed / focus */
.hp-root .hp-toggle, .hp-root .hp-mode, .hp-root .hp-refresh, .hp-root .hp-seg-btn, .hp-root .hp-mrow, .hp-root .hp-sec-fold, .hp-root .hp-app {
  transition: background-color 120ms ease, color 120ms ease; }
.hp-root .hp-toggle:hover, .hp-root .hp-mode:hover, .hp-root .hp-refresh:hover { color: var(--hp-text); background: rgba(255, 255, 255, 0.08); }
.hp-root .hp-toggle:active, .hp-root .hp-mode:active, .hp-root .hp-refresh:active { background: rgba(255, 255, 255, 0.13); }
.hp-root .hp-seg-btn:not(.hp-on):hover { color: var(--hp-text-2); background: rgba(255, 255, 255, 0.06); }
.hp-root .hp-mrow:hover { background: rgba(255, 255, 255, 0.055); }
.hp-root .hp-mrow:active { background: rgba(255, 255, 255, 0.085); }
.hp-root .hp-sec-fold:hover, .hp-root .hp-app:hover { background: rgba(255, 255, 255, 0.04); }
.hp-root :focus { outline: none; }
.hp-root :focus-visible { outline: 2px solid var(--hp-accent-hi); outline-offset: -2px; }
.hp-root .hp-header:focus-visible { outline-offset: -3px; border-radius: 11px 11px 0 0; }

/* newly shown rows fade in once (re-renders reuse nodes, so the 5 s refresh does not replay it) */
@keyframes hp-in { from { opacity: 0; transform: translateY(-2px); } }
.hp-root .hp-detail, .hp-root .hp-banner, .hp-root .hp-alerts { animation: hp-in 160ms ease-out; }
@media (prefers-reduced-motion: reduce) {
  .hp-root, .hp-root *, .hp-root *::before, .hp-root *::after { transition: none !important; animation: none !important; }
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
