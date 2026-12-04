/**
 * @name ControlsPanel
 * @author CCDM
 * @version 1.5.1
 * @description Discord controls in a small panel that docks as a round button next to the Usage and Health buttons. Sound: mute all Discord audio and a volume slider (calls, pings, videos). Themes: an on/off switch for every installed BetterDiscord theme. Look: adapts to whichever theme is enabled (curated controls for Frosted Glass, and automatic CSS-variable controls for other themes). Makes no network requests.
 */

const MARGIN = 8;              // keep this many px between panel and window edge
const MIN_W = 220, MIN_H = 120;
const DEFAULT_RIGHT = 708;     // expanded default: left of HealthPanel's default spot (right 366, 330 px wide) with a 12 px gap
const DEFAULT_Y = 80;
const CARD_GAP = 8;            // px between the docked circle and its hover card
const DOCK_SIZE = 32;          // docked circle, the size of Discord's Invite button
const DOCK_GAP = 8;            // px between the docked circles and the Invite button
const DOCK_POLL_MS = 1000;     // re-check the server header this often (it comes and goes with the view)
const DEFAULT_DOCK_X = 296, DEFAULT_DOCK_Y = 41; // rightmost slot when Discord's server header is absent and no spot is known yet
// Title bar row while ChannelPanes hides the sidebar (data-cv-nosidebar): Controls, Health, Usage from x 180, 30 px apart.
const BAR_X = 180, BAR_STEP = 30, BAR_Y = 4;
// stop() hands the audio hooks to the next start (BetterDiscord's hot reload is stop() then start() of the new file).
// If nothing picks them up within this time the plugin was switched off, and Discord's audio is put back.
const HANDOVER_MS = 1500;
const MAX_LEVEL = 100;         // slider maximum = Discord's normal output volume (its own scale runs to 200)

// ---- Look: per-theme visual controls --------------------------------------------------------------------------------
// Each schema defines its controls as data (type: color | range | url | toggle | select) rendered by one generic
// renderer; any other enabled theme falls back to parsing its own :root / .theme-dark CSS variables.
const LOOK_STYLE_ID = "dc-look-style";
const FALLBACK_LIMIT = 12;
const THEME_SCHEMAS = [
    {
        id: "frosted-glass",
        match: /^Frosted\s*Glass\b/i,
        scoped: false,
        controls: [
            {key: "gradient-primary", var: "--gradient-primary", label: "Primary accent", type: "color", format: "rgb-comma", default: "#673ab7", tip: "Start colour of the theme's accent gradient"},
            {key: "gradient-secondary", var: "--gradient-secondary", label: "Secondary accent", type: "color", format: "rgb-comma", default: "#3f51b5", tip: "End colour of the theme's accent gradient"},
            {key: "link-colour", var: "--link-colour", label: "Link colour", type: "color", format: "hex", default: "#00b0f4", tip: "Colour of links in chat"},
            {key: "bg-blur", var: "--background-image-blur", label: "Background blur", type: "range", min: 0, max: 20, step: 1, unit: "px", default: 5, tip: "Blur on the background image"},
            {key: "middle-brightness", var: "--middle-brightness", label: "Chat darkness", type: "range", min: 0, max: 100, step: 5, unit: "", scale: 0.01, displayUnit: " %", default: 60, tip: "Dark overlay behind the chat area (60 % = theme default)"},
            {key: "left-brightness", var: "--left-brightness", label: "Sidebar darkness", type: "range", min: 0, max: 100, step: 5, unit: "", scale: 0.01, displayUnit: " %", default: 80, tip: "Dark overlay behind the channel and DM list (80 % = theme default)"},
            {key: "window-padding", var: "--window-padding", label: "Window padding", type: "range", min: 0, max: 40, step: 2, unit: "px", default: 20, tip: "Margin around the Discord frame"},
            {key: "window-roundness", var: "--window-roundness", label: "Window roundness", type: "range", min: 0, max: 24, step: 1, unit: "px", default: 10, tip: "Corner roundness of the Discord frame"},
            {key: "bg-image", var: "--background-image", label: "Background picture", type: "url", default: "", placeholder: "Image URL (empty = default)", tip: "Direct http(s) image URL for the background; leave empty for the theme's default picture"},
        ],
    },
];

// Volume model. state.volume is Discord's output volume on its own 0-200 scale (100 = normal, above 100 = boost);
// the slider shows and sets 0-100 % and maps 1:1 onto it, so 60 % = Discord output volume 60. A boost set in
// Discord's settings shows as 100 % and is kept (unmute restores it) until the slider is moved. The same level,
// capped at 100 %, scales the other audio Discord plays: media elements (notification sounds, videos) and Web Audio.
// Muted: Discord's output volume is 0, media elements are muted, Web Audio gains are 0; state.volume keeps the level
// that unmuting restores. Moving the slider while muted only changes that level (no sound until unmuted).

module.exports = class ControlsPanel {
    constructor() {
        this.root = null;
        this.audioHooks = null;
        const saved = BdApi.Data.load("ControlsPanel", "state");
        this.firstRun = !saved;
        this.state = Object.assign({x: null, y: DEFAULT_Y, right: DEFAULT_RIGHT, w: null, h: null, collapsed: true, mode: "float", muted: false, volume: 100, folds: {}}, saved || {});
        if (this.state.mode !== "attached") this.state.mode = "float";
        this.state.looks = cleanLooks(saved && saved.looks);
        this.schemaCache = new Map();
        if (!this.state.folds || typeof this.state.folds !== "object") this.state.folds = {};
        this.onResize = () => {
            if (this.raf) return;
            this.raf = requestAnimationFrame(() => { this.raf = 0; if (this.root) this.place(); });
        };
        this.onStore = () => this.storeChanged();
        // Header / sidebar size changes (sidebar drag, window resize) re-place the docked circle on the next frame.
        this.dockObserver = typeof ResizeObserver === "function" ? new ResizeObserver(this.onResize) : null;
        this.dockHeader = null;
    }

    start() {
        if (this.root) this.stop(); // started twice: undo the first one fully
        BdApi.DOM.addStyle("ControlsPanel", CSS);
        this.takeOverAudio();
        this.takeOverLook();
        this.root = el("div", "dc-root");
        this.root.setAttribute("role", "region");
        this.root.setAttribute("aria-label", "Discord controls");
        this.root.addEventListener("click", event => this.onClick(event));
        this.root.addEventListener("keydown", event => this.onKey(event));
        this.root.addEventListener("mousedown", event => this.onMouseDown(event));
        this.root.addEventListener("input", event => this.onInput(event));
        this.root.addEventListener("change", event => {
            if (event.target.matches("select")) { this.onInput(event); clearTimeout(this.saveTimer); this.saveTimer = 0; this.save(); }
            else if (event.target.matches("input")) { clearTimeout(this.saveTimer); this.saveTimer = 0; this.save(); }
        });
        this.root.addEventListener("contextmenu", event => {
            // Right-click on the docked circle: mute / unmute without opening the panel.
            if (!event.target.closest(".dc-orb")) return;
            event.preventDefault();
            event.stopPropagation();
            this.toggleMute();
        });
        this.root.addEventListener("dblclick", event => {
            // A double click on the circle can land its second click on the freshly opened header; ignore that one.
            if (performance.now() - (this.toggledAt || 0) < 500) return;
            if (event.target.closest(".dc-header") && !event.target.closest("button")) this.toggleCollapsed();
        });
        document.body.appendChild(this.root);
        window.addEventListener("resize", this.onResize);
        // ChannelPanes hiding / showing the sidebar moves the circle at once (the 1 s dock check is for header changes).
        this.barObserver = new MutationObserver(this.onResize);
        this.barObserver.observe(document.documentElement, {attributes: true, attributeFilter: ["data-cv-nosidebar"]});
        this.themesSig = themesSig(this.themes());
        this._dkStart = true;
        this.render();
        this._dkStart = false;
        this.dockTimer = setInterval(() => this.tick(), DOCK_POLL_MS);
    }

    stop() {
        clearInterval(this.dockTimer);
        clearTimeout(this.remuteTimer);
        if (this.dockObserver) this.dockObserver.disconnect();
        if (this.barObserver) this.barObserver.disconnect();
        this.barObserver = null;
        this.dockHeader = null;
        if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = 0; this.save(); }
        if (this.raf) cancelAnimationFrame(this.raf);
        this.raf = 0;
        window.removeEventListener("resize", this.onResize);
        if (this.cleanupPointer) this.cleanupPointer();
        const store = this.store();
        if (store && store.removeChangeListener) store.removeChangeListener(this.onStore);
        this.handOverAudio();
        this.handOverLook();
        BdApi.DOM.removeStyle("ControlsPanel");
        if (window.__dcDock) {
            const dock = dkDock();
            dock.hint(false);
            if (this.root) dock.release("controls");
        }
        if (this.root) this.root.remove();
        this.root = null;
    }

    save() { BdApi.Data.save("ControlsPanel", "state", this.state); }

    // Writes state a second later, so a stream of changes (dock moves, slider drags) is one write.
    saveSoon() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => { this.saveTimer = 0; this.save(); }, 1000);
    }

    // ---- audio: mute and volume for everything Discord plays ------------------------------------
    // Three layers, because Discord plays sound three ways: voice calls go through the native engine (Discord's own
    // output volume), videos and notification sounds are media elements (muted / volume-scaled when they play), and
    // other sounds use Web Audio (routed through a gain node per AudioContext).

    store() { try { return BdApi.Webpack.getStore("MediaEngineStore"); } catch (error) { return null; } }

    outputVolume() {
        try { const v = this.store().getOutputVolume(); return typeof v === "number" && isFinite(v) ? v : null; } catch (error) { return null; }
    }

    setOutputVolume(volume) {
        try { BdApi.Webpack.getByKeys("setOutputVolume").setOutputVolume(volume); } catch (error) { /* voice stays as it was */ }
    }

    // Slider position, 0-100.
    level() { return clamp(Math.round(num(this.state.volume, 100)), 0, MAX_LEVEL); }

    // Takes over the audio hooks and the mute state on start, in this order:
    //  1. hooks a previous ControlsPanel left during a hot reload (stop() then start()), so nothing is undone in between;
    //  2. the mute hooks of a running UsagePanel 1.8.x (which used to own the mute button): its stop() would otherwise
    //     undo them and set Discord's volume back up. Taking its hooks object makes that stop() a no-op;
    //  3. on the very first start, UsagePanel's saved mute state (muted + savedVolume), so Discord stays muted and
    //     the level from before the mute is kept.
    takeOverAudio() {
        let hooks = null;
        const slot = window.__dcAudioHandover;
        if (slot && slot.hooks) { clearTimeout(slot.timer); delete window.__dcAudioHandover; hooks = slot.hooks; }
        const usage = usageInstance();
        if (usage && usage.audioHooks && typeof usage.audioHooks === "object") {
            const old = usage.audioHooks;
            usage.audioHooks = null; // UsagePanel 1.8.x: its play/connect wrappers now pass straight through and its stop() restores nothing
            if (this.firstRun && usage.state && typeof usage.state === "object") this.adopt(usage.state);
            if (hooks) { // already hooked by us: fold its gains and muted elements into ours
                for (const gain of old.gains || []) hooks.gains.add(gain);
                for (const element of old.els || []) hooks.els.add(element);
            } else hooks = old;
        } else if (this.firstRun) this.adopt(BdApi.Data.load("UsagePanel", "state"));
        if (this.firstRun) { this.firstRun = false; this.save(); }
        if (!this.state.muted) { // Discord's own output volume is the truth while sound is on (it may have been changed in its settings)
            const volume = this.outputVolume();
            if (volume !== null && volume !== this.state.volume) { this.state.volume = volume; this.save(); }
        }
        this.audioHooks = installHooks(hooks);
        const store = this.store();
        if (store && store.addChangeListener) store.addChangeListener(this.onStore);
        this.applyAudio();
    }

    adopt(old) {
        if (!old || typeof old !== "object" || typeof old.muted !== "boolean") return;
        this.state.muted = old.muted;
        if (typeof old.savedVolume === "number" && old.savedVolume > 0) this.state.volume = old.savedVolume;
    }

    handOverAudio() {
        const hooks = this.audioHooks;
        this.audioHooks = null;
        if (!hooks) return;
        const slot = window.__dcAudioHandover = {hooks, muted: !!this.state.muted, volume: this.state.volume};
        slot.timer = setTimeout(() => {
            if (window.__dcAudioHandover !== slot) return;
            delete window.__dcAudioHandover;
            releaseHooks(hooks);
            // Switched off while muted: put Discord's own volume back, so removing the plugin never leaves Discord silent.
            if (slot.muted && this.outputVolume() === 0) this.setOutputVolume(slot.volume > 0 ? slot.volume : 100);
        }, HANDOVER_MS);
    }

    // Brings all three layers in line with state.muted and the slider level.
    applyAudio() {
        const hooks = this.audioHooks;
        if (!hooks) return;
        hooks.muted = !!this.state.muted;
        hooks.level = this.level() / 100;
        applyAll(hooks);
        const target = this.state.muted ? 0 : this.state.volume;
        const volume = this.outputVolume();
        if (volume !== null && volume !== target) this.setOutputVolume(target);
    }

    // Discord's output volume changed: from us (no-op), or from Discord's own settings slider. While muted the new value
    // becomes the level to restore and the output goes back to 0 (deferred: Flux forbids dispatching inside a change).
    storeChanged() {
        if (!this.audioHooks) return;
        const volume = this.outputVolume();
        if (volume === null) return;
        if (this.state.muted) {
            if (volume <= 0) return;
            this.state.volume = volume;
            this.save();
            clearTimeout(this.remuteTimer);
            this.remuteTimer = setTimeout(() => { if (this.audioHooks && this.state.muted && this.outputVolume() > 0) this.setOutputVolume(0); }, 0);
            this.render();
        } else if (volume !== this.state.volume) {
            this.state.volume = volume;
            this.saveSoon();
            this.applyAudio();
            this.render();
        }
    }

    toggleMute() { this.setMuted(!this.state.muted); }

    setMuted(muted) {
        this.state.muted = !!muted;
        this.save();
        this.applyAudio();
        this.render();
    }

    setLevel(value) {
        const level = clamp(Math.round(Number(value)), 0, MAX_LEVEL);
        if (!isFinite(level) || level === this.level()) return; // unchanged (also keeps a Discord boost above 100 at 100 %)
        this.state.volume = level;
        this.saveSoon();
        this.applyAudio();
        this.render();
    }

    // ---- look ------------------------------------------------------------------------------------------------------

    // On start: cancel a pending hand-over clean-up (hot reload) and apply active themes' Look overrides.
    takeOverLook() {
        const slot = window.__dcLookHandover;
        if (slot) { clearTimeout(slot.timer); delete window.__dcLookHandover; }
        this.applyLook();
    }

    // stop() leaves the look in place for HANDOVER_MS so a hot reload never flashes the defaults; if no start
    // follows, the plugin was switched off and the theme goes back to its own values.
    handOverLook() {
        const slot = window.__dcLookHandover = {};
        slot.timer = setTimeout(() => {
            if (window.__dcLookHandover !== slot) return;
            delete window.__dcLookHandover;
            const node = document.getElementById(LOOK_STYLE_ID);
            if (node) node.remove();
        }, HANDOVER_MS);
    }

    // Writes the CSS custom properties for whichever theme(s) are enabled; touches only what differs.
    applyLook() {
        const active = this.activeThemes();
        // The properties live in a style rule of their own, not inline on <html>: Discord rewrites <html>'s style
        // attribute from time to time, which dropped inline properties until the next tick (colours flashed back).
        const rootVars = {}, scopedVars = {};
        for (const theme of active) {
            const schema = this.themeSchema(theme);
            const vars = schemaVars(schema, this.state.looks[theme.id]);
            const bucket = schema.scoped ? scopedVars : rootVars;
            for (const prop in vars) bucket[prop] = vars[prop];
        }
        const rootBody = formatVars(rootVars);
        const scopedBody = formatVars(scopedVars);
        const rules = [];
        if (rootBody) rules.push(":root:root:root { " + rootBody + "}");
        if (scopedBody) rules.push(":root:root:root, :root:root:root .theme-dark, :root:root:root .theme-light { " + scopedBody + "}");
        const css = rules.join("\n");
        let node = document.getElementById(LOOK_STYLE_ID);
        if (!css) { if (node) node.remove(); return; }
        if (!node) { node = document.createElement("style"); node.id = LOOK_STYLE_ID; }
        if (node.textContent !== css) node.textContent = css;
        if (node.parentNode !== document.head || node.nextSibling) document.head.appendChild(node); // last in <head>
    }

    setThemeLook(themeId, key, rawValue, immediate) {
        const theme = this.activeThemes().find(t => t.id === themeId);
        if (!theme) return;
        const schema = this.themeSchema(theme);
        const ctrl = schema && schema.controls.find(c => c.key === key);
        if (!ctrl) return;
        const val = cleanControlValue(ctrl, rawValue);
        if (val === undefined) return;
        const bag = Object.assign({}, this.state.looks[themeId] || {});
        if (sameControlValue(ctrl, val, ctrl.default)) delete bag[key];
        else bag[key] = val;
        if (Object.keys(bag).length) this.state.looks[themeId] = bag;
        else delete this.state.looks[themeId];
        this.applyLook();
        if (immediate || ctrl.type === "toggle" || ctrl.type === "select") this.save(); else this.saveSoon();
        this.render();
    }

    toggleThemeLook(themeId, key) {
        const theme = this.activeThemes().find(t => t.id === themeId);
        if (!theme) return;
        const schema = this.themeSchema(theme);
        const ctrl = schema && schema.controls.find(c => c.key === key && c.type === "toggle");
        if (!ctrl) return;
        const cur = readControlValue(ctrl, this.state.looks[themeId] && this.state.looks[themeId][key]);
        this.setThemeLook(themeId, key, !cur, true);
    }

    resetThemeLook(themeId) {
        if (!themeId) return;
        delete this.state.looks[themeId];
        this.applyLook();
        this.save();
        this.render();
    }

    themeLookIsDefault(themeId, schema) {
        const saved = this.state.looks[themeId];
        if (!saved || !schema) return true;
        return schema.controls.every(ctrl => sameControlValue(ctrl, readControlValue(ctrl, saved[ctrl.key]), ctrl.default));
    }

    toggleFold(key) { this.state.folds[key] = !this.state.folds[key]; this.save(); this.render(); }

    // Once a second: put the hooks back if something restored the browser's own functions (UsagePanel 1.8.x's stop()
    // does that when its hooks were not taken over), and follow the dock while collapsed.
    tick() {
        if (this.audioHooks) rehook(this.audioHooks); // sounds play while hidden too
        if (document.hidden) return;                    // nothing to look at: the Look and the dock catch up on the next visible tick
        this.followThemes();                            // switched in BetterDiscord's own settings: show it here too
        if (this.root) this.applyLook(); // Discord rewriting <html>'s style attribute would drop the properties
        this.watchDock();
    }

    // ---- collapse / expand -------------------------------------------------------------------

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
            const target = root.querySelector(this.state.collapsed ? ".dc-orb" : ".dc-toggle");
            if (target) target.focus();
        }
        if (!this.state.collapsed) this.grow();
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
            if (act === "collapse") this.toggleCollapsed();
            else if (act === "mode") this.toggleMode();
            else if (act === "col") dkDock().toggleColumn("controls");
            else if (act === "mute") this.toggleMute();
            else if (act === "fold") this.toggleFold(target.getAttribute("data-fold"));
            else if (act === "reset-look") this.resetThemeLook(target.getAttribute("data-theme"));
            else if (act === "theme-toggle") this.toggleThemeLook(target.getAttribute("data-theme"), target.getAttribute("data-look-key"));
            else if (act === "theme") this.toggleTheme(target.getAttribute("data-theme"));
            return;
        }
        if (this.root.classList.contains("dk-tab") && event.target.closest(".dc-header") && !event.target.closest("button")) {
            if (this._dragMoved) { this._dragMoved = false; return; }
            this.toggledAt = performance.now();
            dkDock().open("controls");
        }
    }

    onInput(event) {
        const target = event.target;
        const themeId = target.getAttribute("data-theme-look");
        if (themeId) { this.setThemeLook(themeId, target.getAttribute("data-look-key"), target.value); return; }
        if (target.matches(".dc-volume .dc-slider")) this.setLevel(target.value);
    }

    onKey(event) {
        const target = event.target;
        if ((event.key === "Enter" || event.key === " ") && target.classList.contains("dc-header") && this.root.classList.contains("dk-tab")) {
            event.preventDefault();
            this.toggledAt = performance.now();
            dkDock().open("controls");
            return;
        }
        if ((event.key === "m" || event.key === "M") && !event.metaKey && !event.ctrlKey && !event.altKey && target.classList.contains("dc-orb")) {
            event.preventDefault();
            this.toggleMute();
            return;
        }
        if (event.key === "Escape" && !this.state.collapsed) {
            event.preventDefault();
            this.toggleCollapsed(); // moves focus to the circle
            return;
        }
        if (target.classList.contains("dc-header") && event.key.startsWith("Arrow")) {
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
        if (event.target.closest(".dc-grip")) return this.startResize(event);
        if (event.target.closest(".dc-header") && !event.target.closest("button")) return this.startDrag(event);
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
            this.root.classList.add("dc-dragging");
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
            this.root.classList.remove("dc-dragging");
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

    // ---- placement --------------------------------------------------------------------------

    // Applies size and position, clamped so the whole panel stays inside the window.
    // Expanded: the panel at its saved position and size. Collapsed: the circle in its dock (placeDocked).
    place() {
        const root = this.root, W = window.innerWidth, H = window.innerHeight;
        if (this.state.collapsed) {
            if (window.__dcDock) { const dock = dkDock(); if (dock.has("controls")) dock.detach("controls"); }
            root.classList.remove("dc-attached");
            return this.placeDocked(W, H);
        }
        if (this.state.mode === "attached") {
            if (this.dockHeader) this.observeDock(null);
            root.classList.add("dc-attached");
            for (const prop of ["left", "top", "right", "width", "height", "maxWidth", "maxHeight"]) {
                if (root.style[prop]) root.style[prop] = "";
            }
            const dropSlot = this._dropSlot || undefined;
            this._dropSlot = null;
            dkDock().attach("controls", {el: root, order: 30, flex: "0 1 auto", minH: 120, restore: !!this._dkStart, slot: dropSlot});
            return;
        }
        if (window.__dcDock) { const dock = dkDock(); if (dock.has("controls")) dock.detach("controls"); }
        root.classList.remove("dc-attached");
        if (this.dockHeader) this.observeDock(null); // nothing to track while the panel is open
        root.style.maxWidth = Math.max(MIN_W, W - 2 * MARGIN) + "px";
        root.style.maxHeight = Math.max(60, H - 2 * MARGIN) + "px";
        root.style.width = this.state.w ? clamp(this.state.w, MIN_W, W - 2 * MARGIN) + "px" : "";
        root.style.height = this.state.h ? clamp(this.state.h, MIN_H, H - 2 * MARGIN) + "px" : "";
        const width = root.offsetWidth, height = root.offsetHeight;
        let x = this.state.right !== null && this.state.right !== undefined ? W - width - this.state.right
            : this.state.x !== null && this.state.x !== undefined ? this.state.x : W - width - DEFAULT_RIGHT;
        x = clamp(x, MARGIN, W - width - MARGIN);
        const y = clamp(num(this.state.y, DEFAULT_Y), MARGIN, H - height - MARGIN);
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

    // Top-left of the docked circle. The three panels share one row, left to right: Controls, Health, Usage.
    // In a server it is Discord's server header (the bar with the server name and the Invite button), vertically
    // centred: UsagePanel rightmost, its right edge DOCK_GAP left of the Invite button (or DOCK_GAP inside the header's
    // right edge when there is no Invite button), HealthPanel one slot left of it when UsagePanel is on the page, and
    // ControlsPanel one slot further left for each of the other two on the page (collapsed or not, so the slots never
    // shift while one is open). Class names carry hashed suffixes, so match by prefix. Without a header (DMs,
    // settings) the circle stays at the last spot seen, kept in state.dock.
    dockSpot(W, H) {
        const others = (document.querySelector(".hp-root") ? 1 : 0) + (document.querySelector(".up-root") ? 1 : 0);
        // Sidebar hidden (ChannelPanes sets data-cv-nosidebar): first in the title bar row, right of its toggle button.
        if (document.documentElement.hasAttribute("data-cv-nosidebar")) return {x: BAR_X, y: BAR_Y};
        const header = document.querySelector('div[class*="sidebar_"] header[class*="header_"]');
        this.observeDock(header);
        let spot = null;
        const box = header ? header.getBoundingClientRect() : null;
        if (box && box.width > 0 && box.height > 0) {
            const invite = header.querySelector('[class*="inviteButton_"]');
            const ib = invite ? invite.getBoundingClientRect() : null;
            const right = ib && ib.width > 0 ? ib.left - DOCK_GAP : box.right - DOCK_GAP;
            spot = {x: Math.round(right - DOCK_SIZE - others * (DOCK_SIZE + DOCK_GAP)), y: Math.round(box.top + (box.height - DOCK_SIZE) / 2)};
            const known = this.state.dock;
            if (!known || known.x !== spot.x || known.y !== spot.y) { this.state.dock = spot; this.saveSoon(); }
        } else {
            const known = this.state.dock;
            spot = known && typeof known.x === "number" && typeof known.y === "number" ? known
                : {x: DEFAULT_DOCK_X - others * (DOCK_SIZE + DOCK_GAP), y: DEFAULT_DOCK_Y};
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

    // Once a second while collapsed: Discord swaps the header in and out (server vs DMs), it can move without
    // resizing, and the other panels come and go. Only touches the DOM when the spot changed.
    watchDock() {
        if (!this.root || !this.state.collapsed || document.hidden) return;
        const spot = this.dockSpot(window.innerWidth, window.innerHeight);
        if (this.root.style.left !== spot.x + "px" || this.root.style.top !== spot.y + "px") this.place();
    }

    // The hover card opens below the docked circle (above when there is no room below), centred on it and kept
    // inside the window. The offsets live in CSS variables on the root, which the re-render never rewrites.
    placeCard(x, y, W, H) {
        const root = this.root, card = root.querySelector(".dc-card");
        if (!card) return;
        const cw = card.offsetWidth, ch = card.offsetHeight, size = root.offsetWidth || DOCK_SIZE; // 24 px in the title bar
        const above = y + size + CARD_GAP + ch > H - MARGIN && y - CARD_GAP - ch >= MARGIN;
        const left = clamp(x + size / 2 - cw / 2, MARGIN, W - cw - MARGIN);
        const top = above ? y - CARD_GAP - ch : clamp(y + size + CARD_GAP, MARGIN, H - ch - MARGIN);
        setVar(root, "--dc-card-x", Math.round(left - x) + "px");
        setVar(root, "--dc-card-y", Math.round(top - y) + "px");
        if (root.classList.contains("dc-card-above") !== above) root.classList.toggle("dc-card-above", above);
    }

    // ---- rendering ---------------------------------------------------------------------------

    render() {
        if (!this.root) return;
        const next = el("div");
        if (this.state.collapsed) {
            next.appendChild(this.orb());
            next.appendChild(this.card());
        } else {
            next.appendChild(this.header());
            const body = keyed("div", "dc-body", "body");
            // One section per control group, each with a fold header; add new groups here.
            for (const section of [this.soundSection(), this.themesSection(), this.lookSection()]) body.appendChild(section);
            next.appendChild(body);
            const grip = keyed("div", "dc-grip", "grip");
            grip.title = "Drag to resize. Double-click to reset size.";
            next.appendChild(grip);
        }
        morphChildren(this.root, next);
        this.root.classList.toggle("dc-collapsed", !!this.state.collapsed);
        this.root.classList.toggle("dc-attached", !this.state.collapsed && this.state.mode === "attached");
        this.root.classList.toggle("dc-muted", !!this.state.muted);
        // The value attribute alone does not move a slider, colour picker or select the user has touched: set the property too.
        for (const input of this.root.querySelectorAll("input[data-want], select[data-want]")) {
            if (input === document.activeElement && input.type === "text") continue;
            if (input.value !== input.getAttribute("data-want")) input.value = input.getAttribute("data-want");
        }
        const grip = this.root.querySelector(".dc-grip");
        if (grip && !grip.dcBound) {
            grip.dcBound = true;
            grip.addEventListener("dblclick", () => { this.state.w = null; this.state.h = null; this.save(); this.place(); });
        }
        this.place();
    }

    // Words for the current sound state, shared by the circle's label, the card and the panel.
    soundWords() {
        const level = this.level(), boost = !this.state.muted && this.state.volume > MAX_LEVEL;
        if (this.state.muted) return {short: "Muted", line: "Unmute restores " + level + " %", label: "Discord audio is muted; unmuting restores " + level + " %."};
        return {short: level === 0 ? "Volume 0 %" : "Sound on", line: "Volume " + level + " %" + (boost ? " (Discord boost " + Math.round(this.state.volume) + ")" : ""),
            label: "Discord audio on, volume " + level + " %."};
    }

    soundIcon() {
        if (this.state.muted) return "muted";
        const level = this.level();
        return level === 0 ? "speaker" : level < 50 ? "soundLow" : "sound";
    }

    // Collapsed view: one round button with a speaker; muted shows a red crossed-out speaker and a red ring.
    orb() {
        const words = this.soundWords();
        const orb = keyed("button", "dc-orb" + (this.state.muted ? " dc-orb-muted" : ""), "orb");
        orb.setAttribute("type", "button");
        orb.setAttribute("data-act", "collapse");
        orb.setAttribute("data-muted", this.state.muted ? "true" : "false");
        orb.setAttribute("aria-expanded", "false");
        orb.setAttribute("aria-label", "Controls: " + words.label + " Right-click or press M to " + (this.state.muted ? "unmute" : "mute") + ". Expand panel");
        orb.appendChild(icon(this.soundIcon()));
        return orb;
    }

    // Hover / focus card below the docked circle. It never takes the pointer, so it cannot block a click or a drag.
    card() {
        const words = this.soundWords();
        const card = keyed("div", "dc-card", "card");
        card.setAttribute("aria-hidden", "true"); // the circle's aria-label carries the same text
        const head = el("div", "dc-card-head");
        const title = el("span", "dc-title");
        title.appendChild(icon("logo"));
        title.appendChild(el("span", null, "Controls"));
        head.appendChild(title);
        head.appendChild(el("span", "dc-chip" + (this.state.muted ? " dc-chip-muted" : " dc-chip-on"), words.short));
        card.appendChild(head);
        const body = el("div", "dc-card-body");
        body.appendChild(el("div", "dc-card-line", words.line));
        body.appendChild(el("div", "dc-card-hint", "Click to open · right-click to " + (this.state.muted ? "unmute" : "mute")));
        card.appendChild(body);
        return card;
    }

    header() {
        const header = keyed("div", "dc-header", "hdr");
        header.setAttribute("tabindex", "0");
        header.title = "Drag to move · double-click to collapse · arrow keys move when focused";
        const title = el("span", "dc-title");
        title.appendChild(icon("logo"));
        title.appendChild(el("span", null, "Controls"));
        header.appendChild(title);
        const chip = el("span", "dc-chip" + (this.state.muted ? " dc-chip-muted" : " dc-chip-on"), this.soundWords().short);
        header.appendChild(chip);
        const attached = this.state.mode === "attached";
        if (attached) {
            const colBtn = el("button", "dc-mode dk-col-btn");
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
        const modeBtn = el("button", "dc-mode" + (attached ? " dc-mode-on" : ""));
        modeBtn.appendChild(icon(attached ? "float" : "dock"));
        modeBtn.setAttribute("type", "button");
        modeBtn.setAttribute("data-act", "mode");
        modeBtn.setAttribute("aria-pressed", String(attached));
        modeBtn.setAttribute("aria-label", attached ? "Float" : "Attach to the right side");
        modeBtn.title = attached ? "Float" : "Attach to the right side";
        header.appendChild(modeBtn);
        const toggle = el("button", "dc-toggle");
        toggle.appendChild(icon("chevron"));
        toggle.setAttribute("aria-label", "Collapse panel");
        toggle.setAttribute("type", "button");
        toggle.setAttribute("data-act", "collapse");
        toggle.setAttribute("aria-expanded", "true");
        toggle.title = "Collapse (Esc)";
        header.appendChild(toggle);
        return header;
    }

    // Sound: mute toggle + volume slider for all Discord audio.
    soundSection() {
        const muted = !!this.state.muted, level = this.level();
        const section = this.sectionHead("sound", "Sound", muted ? "Muted" : level + " %");
        if (this.state.folds.sound) return section;

        const mute = keyed("button", "dc-mute" + (muted ? " dc-mute-on" : ""), "mute");
        mute.setAttribute("type", "button");
        mute.setAttribute("data-act", "mute");
        mute.setAttribute("aria-pressed", muted ? "true" : "false");
        mute.title = muted ? "Discord is muted (calls, pings, videos). Click to unmute" : "Mute all Discord audio (calls, pings, videos)";
        mute.appendChild(icon(muted ? "muted" : "sound"));
        const words = el("span", "dc-mute-text");
        words.appendChild(el("span", "dc-mute-main", muted ? "Muted" : "Sound on"));
        words.appendChild(el("span", "dc-mute-sub", muted ? "Click to unmute" : "Click to mute all Discord audio"));
        mute.appendChild(words);
        section.appendChild(mute);

        const row = keyed("div", "dc-volume" + (muted ? " dc-volume-muted" : ""), "vol");
        const sliderId = "dc-volume-slider";
        const label = el("label", "dc-volume-label");
        label.setAttribute("for", sliderId);
        label.appendChild(icon(muted ? "muted" : level === 0 ? "speaker" : level < 50 ? "soundLow" : "sound"));
        label.appendChild(el("span", "dc-sr", "Volume"));
        row.appendChild(label);
        const slider = keyed("input", "dc-slider", "slider");
        slider.id = sliderId;
        slider.setAttribute("data-want", String(level));
        slider.setAttribute("type", "range");
        slider.setAttribute("min", "0");
        slider.setAttribute("max", String(MAX_LEVEL));
        slider.setAttribute("step", "1");
        slider.setAttribute("value", String(level));
        slider.setAttribute("aria-valuetext", level + " %" + (muted ? ", muted" : ""));
        slider.title = (muted ? "Level restored when you unmute: " : "Volume of all Discord audio: ") + level + " % (100 % = Discord's normal level)" +
            (!muted && this.state.volume > MAX_LEVEL ? ". Discord's output boost (" + Math.round(this.state.volume) + ") is kept until you move this" : "");
        slider.style.setProperty("--dc-fill", level + "%");
        row.appendChild(slider);
        const pct = el("span", "dc-pct", String(level));
        pct.appendChild(el("span", "dc-pct-sign", " %"));
        row.appendChild(pct);
        section.appendChild(row);
        section.appendChild(el("div", "dc-note", muted ? "Muted: the slider sets the level that unmuting restores." : "Calls, pings, videos and other Discord sounds."));
        return section;
    }

    // A section with a fold header (click to hide / show; remembered). `summary` shows on the header while folded.
    sectionHead(key, label, summary) {
        const folded = !!this.state.folds[key];
        const section = keyed("section", "dc-section" + (folded ? " dc-folded" : ""), "sec:" + key);
        section.setAttribute("aria-label", label);
        const head = keyed("button", "dc-section-head", "head");
        head.setAttribute("type", "button");
        head.setAttribute("data-act", "fold");
        head.setAttribute("data-fold", key);
        head.setAttribute("aria-expanded", folded ? "false" : "true");
        head.title = (folded ? "Show " : "Hide ") + label.toLowerCase() + " controls";
        head.appendChild(icon("caret"));
        head.appendChild(el("span", "dc-section-label", label));
        if (folded && summary) head.appendChild(el("span", "dc-section-summary", summary));
        section.appendChild(head);
        return section;
    }

    // ---- themes -------------------------------------------------------------------------------------------------

    // BetterDiscord's installed themes, read fresh each time: [{id, name, author, version, filename, css, on}], by name.
    themes() {
        const api = themesApi();
        if (!api) return null;
        try {
            return api.getAll().filter(t => t && (t.id || t.name)).map(t => {
                const id = String(t.id || t.name);
                return {id, name: String(t.name || id), author: typeof t.author === "string" ? t.author : "", version: typeof t.version === "string" ? t.version : "",
                    filename: typeof t.filename === "string" ? t.filename : "",
                    css: typeof t.css === "string" ? t.css : typeof t.fileContent === "string" ? t.fileContent : "",
                    on: !!api.isEnabled(id)};
            }).sort((a, b) => a.name.localeCompare(b.name, undefined, {sensitivity: "base"}));
        } catch (error) { return null; }
    }

    // Enabled themes that Look should drive.
    activeThemes() {
        const list = this.themes();
        return list ? list.filter(t => t.on) : [];
    }

    themeSchema(theme) {
        const match = THEME_SCHEMAS.find(s => s.match.test(theme.id) || s.match.test(theme.name));
        if (match) return match;
        const css = readThemeCss(theme);
        const key = theme.id + "\0" + css.length + "\0" + css.slice(0, 128);
        let parsed = this.schemaCache.get(key);
        if (!parsed) {
            parsed = parseFallbackSchema(css);
            if (this.schemaCache.size > 32) this.schemaCache.clear();
            this.schemaCache.set(key, parsed);
        }
        return parsed;
    }

    toggleTheme(id) {
        const api = themesApi();
        if (!api || !id) return;
        try { if (api.isEnabled(id)) api.disable(id); else api.enable(id); }
        catch (error) { try { BdApi.UI.showToast("Could not switch the theme: " + (error && error.message || error), {type: "error"}); } catch (e) { /* no toast */ } }
        this.themesSig = themesSig(this.themes());
        this.applyLook();
        this.render();
    }

    // Called by tick(): re-render when a theme was switched somewhere else (BetterDiscord's own settings).
    followThemes() {
        const sig = themesSig(this.themes());
        if (sig === this.themesSig) return;
        this.themesSig = sig;
        if (this.root && !this.state.collapsed) this.render();
    }

    themesSection() {
        const list = this.themes();
        const on = list ? list.filter(t => t.on) : [];
        const section = this.sectionHead("themes", "Themes", !list ? "" : on.length ? on.map(t => shortTheme(t.name)).join(", ") : "None on");
        if (this.state.folds.themes) return section;
        if (!list) { section.appendChild(el("div", "dc-note", "BetterDiscord's theme list is not available here.")); return section; }
        if (!list.length) { section.appendChild(el("div", "dc-note", "No themes installed. Theme files go in BetterDiscord's themes folder.")); return section; }
        const box = keyed("div", "dc-themes", "themes");
        box.setAttribute("role", "group");
        box.setAttribute("aria-label", "Themes");
        for (const theme of list) {
            const row = keyed("button", "dc-theme" + (theme.on ? " dc-theme-on" : ""), "theme:" + theme.id);
            row.setAttribute("type", "button");
            row.setAttribute("role", "switch");
            row.setAttribute("aria-checked", theme.on ? "true" : "false");
            row.setAttribute("data-act", "theme");
            row.setAttribute("data-theme", theme.id);
            row.title = (theme.on ? "Turn off " : "Turn on ") + theme.name;
            const text = el("span", "dc-theme-text");
            text.appendChild(el("span", "dc-theme-name", theme.name));
            const meta = [theme.author, theme.version && "v" + theme.version].filter(Boolean).join(" · ");
            if (meta) text.appendChild(el("span", "dc-theme-meta", meta));
            row.appendChild(text);
            row.appendChild(el("span", "dc-switch"));
            box.appendChild(row);
        }
        section.appendChild(box);
        if (on.length > 1) section.appendChild(el("div", "dc-note", "Several themes on at once can clash."));
        return section;
    }

    // Look: per-theme visual controls, previewed live while a control moves.
    lookSection() {
        const list = this.themes();
        const active = list ? list.filter(t => t.on) : [];
        const summary = !list ? "" : !active.length ? "None on" : active.map(t => shortTheme(t.name)).join(", ");
        const section = this.sectionHead("look", "Look", summary);
        if (this.state.folds.look) return section;
        if (!list) {
            section.appendChild(el("div", "dc-note dc-look-note", "BetterDiscord's theme list is not available here."));
            return section;
        }
        if (!active.length) {
            section.appendChild(el("div", "dc-note dc-look-note", "Turn on a theme under Themes to customise its look."));
            return section;
        }
        const multi = active.length > 1;
        for (const theme of active) {
            const container = multi ? keyed("div", "dc-look-group", "lg:" + theme.id) : section;
            if (multi) {
                container.setAttribute("data-look-theme", theme.id);
                container.appendChild(el("div", "dc-look-subhead", shortTheme(theme.name)));
            }
            this.appendThemeLook(container, theme);
            if (multi) section.appendChild(container);
        }
        return section;
    }

    appendThemeLook(container, theme) {
        const schema = this.themeSchema(theme);
        if (!schema || !schema.controls.length) {
            container.appendChild(el("div", "dc-note dc-look-note", "No adjustable settings found in this theme."));
            return;
        }
        const saved = this.state.looks[theme.id] || {};
        for (const ctrl of schema.controls) {
            const val = readControlValue(ctrl, saved[ctrl.key]);
            container.appendChild(this.renderControl(theme.id, ctrl, val));
        }
        const reset = keyed("button", "dc-reset" + (this.themeLookIsDefault(theme.id, schema) ? " dc-reset-idle" : ""), "reset:" + theme.id);
        reset.setAttribute("type", "button");
        reset.setAttribute("data-act", "reset-look");
        reset.setAttribute("data-theme", theme.id);
        reset.title = "Reset " + shortTheme(theme.name) + " back to the theme's own defaults";
        reset.textContent = "Reset look";
        container.appendChild(reset);
    }

    // One generic renderer for all data-driven theme controls (color, range, toggle, select).
    renderControl(themeId, ctrl, val) {
        const key = "tlook:" + themeId + ":" + ctrl.key;
        const id = "dc-tlook-" + slug(themeId) + "-" + slug(ctrl.key);
        const changed = !sameControlValue(ctrl, val, ctrl.default);
        if (ctrl.type === "color") {
            const row = keyed("div", "dc-look-color-row", key);
            const label = el("label", "dc-look-label", ctrl.label);
            label.setAttribute("for", id);
            row.appendChild(label);
            const wrap = el("span", "dc-look-color-wrap");
            wrap.appendChild(el("span", "dc-look-value dc-look-hex", val));
            const input = keyed("input", "dc-color dc-color-solid" + (changed ? " dc-color-on" : ""), "color");
            input.id = id;
            input.setAttribute("type", "color");
            input.setAttribute("value", val);
            input.setAttribute("data-want", val);
            input.setAttribute("data-theme-look", themeId);
            input.setAttribute("data-look-key", ctrl.key);
            input.setAttribute("data-var", ctrl.var);
            input.setAttribute("aria-label", ctrl.label);
            input.title = (ctrl.tip || ctrl.label) + " (" + val + ")";
            wrap.appendChild(input);
            row.appendChild(wrap);
            return row;
        }
        if (ctrl.type === "toggle") {
            const row = keyed("div", "dc-look-toggle-row", key);
            const label = el("span", "dc-look-label", ctrl.label);
            row.appendChild(label);
            const btn = keyed("button", "dc-look-toggle" + (val ? " dc-look-toggle-on" : ""), "toggle");
            btn.id = id;
            btn.setAttribute("type", "button");
            btn.setAttribute("role", "switch");
            btn.setAttribute("aria-checked", val ? "true" : "false");
            btn.setAttribute("aria-label", ctrl.label);
            btn.setAttribute("data-act", "theme-toggle");
            btn.setAttribute("data-theme", themeId);
            btn.setAttribute("data-look-key", ctrl.key);
            btn.setAttribute("data-var", ctrl.var);
            btn.title = ctrl.tip || ctrl.label;
            btn.appendChild(el("span", "dc-switch"));
            row.appendChild(btn);
            return row;
        }
        if (ctrl.type === "select") {
            const row = keyed("div", "dc-look-select-row", key);
            const label = el("label", "dc-look-label", ctrl.label);
            label.setAttribute("for", id);
            row.appendChild(label);
            const select = keyed("select", "dc-select", "select");
            select.id = id;
            select.setAttribute("data-want", String(val));
            select.setAttribute("data-theme-look", themeId);
            select.setAttribute("data-look-key", ctrl.key);
            select.setAttribute("data-var", ctrl.var);
            select.setAttribute("aria-label", ctrl.label);
            select.title = ctrl.tip || ctrl.label;
            for (const opt of ctrl.options || []) {
                const o = el("option", null, opt.label || opt.value);
                o.setAttribute("value", String(opt.value));
                if (String(opt.value) === String(val)) o.setAttribute("selected", "");
                select.appendChild(o);
            }
            row.appendChild(select);
            return row;
        }
        if (ctrl.type === "url") {
            const row = keyed("div", "dc-look-url-row", key);
            const label = el("label", "dc-look-label", ctrl.label);
            label.setAttribute("for", id);
            row.appendChild(label);
            const input = keyed("input", "dc-url-input", "url");
            input.id = id;
            input.setAttribute("type", "text");
            input.setAttribute("value", val);
            input.setAttribute("data-want", val);
            input.setAttribute("data-theme-look", themeId);
            input.setAttribute("data-look-key", ctrl.key);
            input.setAttribute("data-var", ctrl.var);
            input.setAttribute("placeholder", ctrl.placeholder || "Image URL (empty = default)");
            input.setAttribute("spellcheck", "false");
            input.setAttribute("autocomplete", "off");
            input.setAttribute("aria-label", ctrl.label);
            input.title = ctrl.tip || ctrl.label;
            row.appendChild(input);
            return row;
        }
        // range
        const text = formatRangeValue(ctrl, val);
        const row = keyed("div", "dc-look-row", key);
        const label = el("label", "dc-look-label", ctrl.label);
        label.setAttribute("for", id);
        row.appendChild(label);
        row.appendChild(el("span", "dc-look-value", text));
        const slider = keyed("input", "dc-slider", "slider");
        slider.id = id;
        slider.setAttribute("type", "range");
        slider.setAttribute("min", String(ctrl.min));
        slider.setAttribute("max", String(ctrl.max));
        slider.setAttribute("step", String(ctrl.step));
        slider.setAttribute("value", String(val));
        slider.setAttribute("data-want", String(val));
        slider.setAttribute("data-theme-look", themeId);
        slider.setAttribute("data-look-key", ctrl.key);
        slider.setAttribute("data-var", ctrl.var);
        slider.setAttribute("aria-valuetext", text);
        slider.title = ctrl.tip || ctrl.label;
        const span = ctrl.max - ctrl.min;
        slider.style.setProperty("--dc-fill", (span > 0 ? Math.round((val - ctrl.min) / span * 100) : 0) + "%");
        row.appendChild(slider);
        return row;
    }
};

// ---- look helpers ----------------------------------------------------------------------------------------------------

// Preserves per-theme saved overrides across restarts (per-control clamping happens against each theme's schema).
function cleanLooks(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const themeId of Object.keys(raw)) {
        const entry = raw[themeId];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const bag = {};
        for (const k of Object.keys(entry)) {
            const v = entry[k];
            if (typeof v === "string" || (typeof v === "number" && isFinite(v)) || typeof v === "boolean") bag[k] = v;
        }
        if (Object.keys(bag).length) out[themeId] = bag;
    }
    return out;
}

function cleanControlValue(ctrl, raw) {
    if (ctrl.type === "color") return hexColor(raw);
    if (ctrl.type === "toggle") return typeof raw === "boolean" ? raw : undefined;
    if (ctrl.type === "url") return cleanImageUrl(raw);
    if (ctrl.type === "select") {
        const s = String(raw);
        return (ctrl.options || []).some(o => String(o.value) === s) ? s : undefined;
    }
    const n = Number(raw);
    if (!isFinite(n)) return undefined;
    const clamped = clamp(n, ctrl.min, ctrl.max);
    return roundStep(clamped, ctrl.step || 1);
}

function readControlValue(ctrl, saved) {
    if (saved === undefined || saved === null) return ctrl.default;
    const v = cleanControlValue(ctrl, saved);
    return v === undefined ? ctrl.default : v;
}

function sameControlValue(ctrl, a, b) {
    if (ctrl.type === "range") return Math.abs(Number(a) - Number(b)) < 1e-6;
    return a === b;
}

function schemaVars(schema, saved) {
    const vars = {};
    if (!schema || !schema.controls || !saved) return vars;
    for (const ctrl of schema.controls) {
        const val = readControlValue(ctrl, saved[ctrl.key]);
        if (sameControlValue(ctrl, val, ctrl.default)) continue;
        emitControlVars(ctrl, val, vars);
    }
    return vars;
}

function emitControlVars(ctrl, val, out) {
    if (ctrl.type === "color") {
        const fmt = ctrl.format || "hex";
        if (fmt === "rgb-comma") out[ctrl.var] = rgbOf(val).join(", ");
        else if (fmt === "rgb-func") out[ctrl.var] = "rgb(" + rgbOf(val).join(", ") + ")";
        else if (fmt === "rgba-func") out[ctrl.var] = "rgba(" + rgbOf(val).join(", ") + ", " + ctrl.alpha + ")";
        else if (fmt === "hsl-func") {
            const [h, s, l] = hexToHsl(val);
            out[ctrl.var] = "hsl(" + h + ", " + s + "%, " + l + "%)";
        } else if (fmt === "hsla-func") {
            const [h, s, l] = hexToHsl(val);
            out[ctrl.var] = "hsla(" + h + ", " + s + "%, " + l + "%, " + ctrl.alpha + ")";
        } else out[ctrl.var] = val;
        return;
    }
    if (ctrl.type === "toggle") {
        out[ctrl.var] = val ? (ctrl.onValue !== undefined ? ctrl.onValue : "initial") : (ctrl.offValue !== undefined ? ctrl.offValue : "none");
        return;
    }
    if (ctrl.type === "select") {
        out[ctrl.var] = String(val);
        return;
    }
    if (ctrl.type === "url") {
        if (val) out[ctrl.var] = 'url("' + val.replace(/["\\]/g, "") + '")';
        return;
    }
    const scaled = ctrl.scale !== undefined ? round4(val * ctrl.scale) : round4(val);
    out[ctrl.var] = scaled + (ctrl.unit || "");
}

function formatVars(vars) {
    let body = "";
    for (const prop of Object.keys(vars)) {
        const value = vars[prop];
        if (value !== undefined && value !== null) body += prop + ": " + value + "; ";
    }
    return body;
}

function formatRangeValue(ctrl, val) {
    if (ctrl.displayUnit !== undefined) return String(val) + ctrl.displayUnit;
    if (ctrl.unit === "deg") return String(val) + "°";
    if (ctrl.unit === "%") return String(val) + " %";
    if (ctrl.unit) return String(val) + " " + ctrl.unit;
    return String(val);
}

// Reads a theme's raw CSS from BetterDiscord's theme object or its loaded <style> element.
function readThemeCss(theme) {
    if (theme.css && theme.css.trim()) return theme.css;
    const api = themesApi();
    if (api && typeof api.get === "function") {
        try {
            const full = api.get(theme.id);
            if (full) {
                if (typeof full.css === "string" && full.css.trim()) return full.css;
                if (typeof full.fileContent === "string" && full.fileContent.trim()) return full.fileContent;
            }
        } catch (error) { /* fall through to DOM */ }
    }
    const ids = [theme.id, "theme-" + theme.id.replace(/\W/g, ""), theme.name, theme.filename].filter(Boolean);
    for (const sid of ids) {
        const node = document.getElementById(sid);
        if (node && node.tagName === "STYLE" && node.textContent && node.textContent.trim()) return node.textContent;
    }
    const container = document.querySelector("bd-themes");
    if (container) {
        for (const style of container.querySelectorAll("style")) {
            if (ids.includes(style.id) && style.textContent && style.textContent.trim()) return style.textContent;
        }
    }
    return "";
}

// Generic fallback: extracts up to 12 colour / numeric custom properties from top-level :root / .theme-dark blocks.
function parseFallbackSchema(css) {
    if (!css || typeof css !== "string") return {id: "fallback", scoped: false, controls: []};
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@import[^;]*;/gi, "");
    const found = new Map(); // prop -> {raw, priority, scoped}
    const scan = src => {
        let i = 0;
        while (i < src.length) {
            const open = src.indexOf("{", i);
            if (open === -1) break;
            const sel = src.slice(i, open).trim();
            let depth = 1, j = open + 1;
            while (j < src.length && depth > 0) {
                const ch = src[j++];
                if (ch === "{") depth++;
                else if (ch === "}") depth--;
            }
            const body = src.slice(open + 1, j - 1);
            i = j;
            if (/^@(supports|layer)\b/i.test(sel)) { scan(body); continue; }
            if (/^@/i.test(sel)) continue;
            const kind = classifyRootSelector(sel);
            if (!kind) continue;
            // Strip any nested blocks if CSS nesting is present.
            const flat = body.replace(/\{[\s\S]*?\}/g, "");
            for (const decl of flat.split(";")) {
                const colon = decl.indexOf(":");
                if (colon === -1) continue;
                const prop = decl.slice(0, colon).trim();
                if (!/^--[a-zA-Z0-9_-]+$/.test(prop)) continue;
                if (/^--(version|update-notice)/i.test(prop)) continue;
                const raw = decl.slice(colon + 1).replace(/!important\s*$/i, "").trim();
                const prev = found.get(prop);
                if (!prev || kind.priority >= prev.priority) found.set(prop, {raw, priority: kind.priority, scoped: kind.scoped});
            }
        }
    };
    scan(clean);
    const controls = [];
    let scoped = false;
    for (const [prop, info] of found.entries()) {
        if (controls.length >= FALLBACK_LIMIT) break;
        const ctrl = fallbackControl(prop, info.raw);
        if (!ctrl) continue;
        if (info.scoped) scoped = true;
        controls.push(ctrl);
    }
    return {id: "fallback", scoped, controls};
}

function classifyRootSelector(sel) {
    let best = null;
    for (const part of sel.split(",")) {
        const s = part.trim();
        if (/^(:root|html)$/i.test(s)) best = !best || 3 > best.priority ? {priority: 3, scoped: false} : best;
        else if (/^((:root|html)\s*)?\.theme-dark$/i.test(s)) best = !best || 2 > best.priority ? {priority: 2, scoped: true} : best;
        else if (/^((:root|html)\s*)?\.theme-light$/i.test(s)) best = !best || 1 > best.priority ? {priority: 1, scoped: true} : best;
    }
    return best;
}

function fallbackControl(prop, raw) {
    if (!raw || /var\(|calc\(|url\(|gradient\(|color-mix\(|['"]/i.test(raw)) return null;
    if (/^(none|inherit|initial|unset|transparent|auto|normal|cover|contain|center|fixed)$/i.test(raw)) return null;
    const key = prop.replace(/^--/, "");
    const label = varLabel(prop);
    const col = parseCssColor(raw);
    if (col) return Object.assign({key, var: prop, label, type: "color", default: col.hex, tip: prop + " (default " + raw + ")"}, col);
    const numMatch = /^(-?\d+(?:\.\d+)?)(px|%|deg)?$/i.exec(raw);
    if (!numMatch) return null;
    const v = Number(numMatch[1]), unit = (numMatch[2] || "").toLowerCase();
    if (!isFinite(v)) return null;
    const range = rangeBounds(prop, v, unit);
    return {key, var: prop, label, type: "range", min: range.min, max: range.max, step: range.step, unit, default: v, tip: prop + " (default " + raw + ")"};
}

function rangeBounds(prop, v, unit) {
    const isInt = Math.abs(v - Math.round(v)) < 1e-6;
    if (unit === "deg") return {min: v < 0 ? -360 : 0, max: 360, step: isInt && v % 5 === 0 ? 5 : 1};
    if (unit === "%") {
        if (v < 0) { const lim = Math.max(100, Math.ceil(Math.abs(v) * 2)); return {min: -lim, max: lim, step: 1}; }
        if (v <= 100) return {min: 0, max: 100, step: isInt ? 1 : 0.5};
        return {min: 0, max: Math.max(200, Math.ceil(v * 2 / 10) * 10), step: 5};
    }
    if (unit === "px") {
        if (v < 0) { const lim = Math.max(40, Math.ceil(Math.abs(v) * 2)); return {min: -lim, max: lim, step: 1}; }
        if (v === 0) return {min: 0, max: 40, step: 1};
        if (v <= 10) return {min: 0, max: 32, step: isInt ? 1 : 0.5};
        if (v <= 100) return {min: 0, max: Math.ceil(v * 2 / 4) * 4, step: 1};
        return {min: Math.floor(v * 0.5 / 10) * 10, max: Math.ceil(v * 2 / 10) * 10, step: 10};
    }
    // plain number
    if (/hue/i.test(prop) && v >= 0 && v <= 360) return {min: 0, max: 360, step: isInt && v % 5 === 0 ? 5 : 1};
    if (v >= 0 && v <= 1) {
        const mult05 = Math.abs(v * 20 - Math.round(v * 20)) < 1e-6;
        return {min: 0, max: 1, step: mult05 ? 0.05 : 0.01};
    }
    if (v < 0) { const lim = Math.ceil(Math.abs(v) * 2); return {min: -lim, max: lim, step: isInt ? 1 : 0.1}; }
    if (v <= 10) return {min: 0, max: Math.max(10, Math.ceil(v * 2)), step: isInt ? 1 : 0.1};
    return {min: 0, max: Math.ceil(v * 2 / 10) * 10, step: 1};
}

function parseCssColor(raw) {
    const s = raw.trim();
    const h6 = /^#([0-9a-f]{6})$/i.exec(s);
    if (h6) return {hex: "#" + h6[1].toLowerCase(), format: "hex"};
    const h3 = /^#([0-9a-f]{3})$/i.exec(s);
    if (h3) {
        const [a, b, c] = h3[1].toLowerCase();
        return {hex: "#" + a + a + b + b + c + c, format: "hex"};
    }
    const rgbTrip = /^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})$/.exec(s);
    if (rgbTrip) {
        const [r, g, b] = rgbTrip.slice(1).map(Number);
        if (r <= 255 && g <= 255 && b <= 255) return {hex: rgbToHex(r, g, b), format: "rgb-comma"};
    }
    const rgbFn = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(s);
    if (rgbFn) {
        const [r, g, b] = rgbFn.slice(1, 4).map(Number);
        if (r <= 255 && g <= 255 && b <= 255) {
            if (rgbFn[4] !== undefined) {
                const a = rgbFn[4].endsWith("%") ? round4(parseFloat(rgbFn[4]) / 100) : round4(Number(rgbFn[4]));
                if (isFinite(a) && a >= 0 && a <= 1) return {hex: rgbToHex(r, g, b), format: "rgba-func", alpha: a};
            }
            return {hex: rgbToHex(r, g, b), format: "rgb-func"};
        }
    }
    const hslFn = /^hsla?\(\s*(-?\d+(?:\.\d+)?)(?:deg)?\s*[,\s]\s*(\d+(?:\.\d+)?)%\s*[,\s]\s*(\d+(?:\.\d+)?)%(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(s);
    if (hslFn) {
        const h = Number(hslFn[1]), sat = Number(hslFn[2]), lit = Number(hslFn[3]);
        if (sat <= 100 && lit <= 100) {
            const hex = hslToHex(h, sat, lit);
            if (hslFn[4] !== undefined) {
                const a = hslFn[4].endsWith("%") ? round4(parseFloat(hslFn[4]) / 100) : round4(Number(hslFn[4]));
                if (isFinite(a) && a >= 0 && a <= 1) return {hex, format: "hsla-func", alpha: a};
            }
            return {hex, format: "hsl-func"};
        }
    }
    return null;
}

function varLabel(prop) {
    const s = prop.replace(/^--/, "").replace(/[-_]+/g, " ").trim();
    return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : prop;
}

function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }

function themesApi() {
    try { const api = BdApi.Themes; return api && typeof api.getAll === "function" && typeof api.isEnabled === "function" ? api : null; }
    catch (error) { return null; }
}

function themesSig(list) { return list ? list.map(t => t.id + (t.on ? "+" : "-")).join("|") : "none"; }

function shortTheme(name) { return name.replace(/\s+for BetterDiscord$/i, "").replace(/\s+v?\d+(\.\d+)*$/i, ""); }

function hexColor(value) {
    if (typeof value !== "string") return null;
    const match = /^#?([0-9a-f]{6})$/i.exec(value.trim());
    return match ? "#" + match[1].toLowerCase() : null;
}

function cleanImageUrl(raw) {
    if (typeof raw !== "string") return undefined;
    const s = raw.trim();
    if (!s) return "";
    if (!/^https?:\/\/[^\s"'()\\<>]+$/i.test(s)) return undefined;
    try { const u = new URL(s); return (u.protocol === "http:" || u.protocol === "https:") && u.hostname ? u.href : undefined; }
    catch (error) { return undefined; }
}

function rgbOf(hex) { return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)); }

function rgbToHex(r, g, b) { return "#" + [r, g, b].map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join(""); }

function hexToHsl(hex) {
    const [r, g, b] = rgbOf(hex).map(v => v / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    const l = (max + min) / 2;
    let h = 0, s = 0;
    if (d !== 0) {
        s = d / (1 - Math.abs(2 * l - 1));
        if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
        else if (max === g) h = ((b - r) / d + 2) * 60;
        else h = ((r - g) / d + 4) * 60;
    }
    return [Math.round(h) % 360, Math.round(s * 100), Math.round(l * 100)];
}

function hslToHex(h, s, l) {
    h = ((Number(h) % 360) + 360) % 360;
    s = clamp(Number(s), 0, 100) / 100;
    l = clamp(Number(l), 0, 100) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs((h / 60) % 2 - 1));
    const m = l - c / 2;
    let r = 0, g = 0, b = 0;
    if (h < 60) [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

function round4(value) { return Math.round(value * 10000) / 10000; }
function roundStep(value, step) {
    const inv = Math.round(1 / step);
    return step < 1 && inv > 1 ? Math.round(value * inv) / inv : Math.round(value);
}

// ---- audio hooks (module level: they outlive one plugin instance during a hot reload) ---------------------------
// hooks = {play, connect, disconnect: the browser's own functions; gains: Set of GainNodes, byCtx: AudioContext ->
// GainNode; els: media elements we muted; touched: media elements whose volume we scaled, base: element -> {base, set};
// muted, level (0-1); wrapPlay / wrapConnect / wrapDisconnect: our replacements}. UsagePanel 1.8.x kept the first five
// under the same names, so its object can be taken over as it is.

function installHooks(hooks) {
    if (!hooks) hooks = {play: HTMLMediaElement.prototype.play, connect: AudioNode.prototype.connect, disconnect: AudioNode.prototype.disconnect, gains: new Set(), byCtx: new WeakMap(), els: new Set()};
    if (!hooks.touched) hooks.touched = new Set();
    if (!hooks.base) hooks.base = new WeakMap();
    if (typeof hooks.muted !== "boolean") hooks.muted = false;
    if (typeof hooks.level !== "number") hooks.level = 1;
    { // fresh wrappers on every start, so a hot reload runs the new file's code (the old wrappers drop out of the chain)
        hooks.wrapPlay = function () {
            try { applyElement(hooks, this); } catch (error) { /* play untouched */ }
            return hooks.play.apply(this, arguments);
        };
        const gainFor = dest => {
            let gain = hooks.byCtx.get(dest.context);
            if (!gain) {
                gain = dest.context.createGain();
                gain.gain.value = hooks.muted ? 0 : hooks.level;
                hooks.connect.call(gain, dest);
                hooks.byCtx.set(dest.context, gain);
                hooks.gains.add(gain);
            }
            return gain;
        };
        const reroute = original => function () {
            const args = Array.from(arguments);
            try { if (args[0] instanceof AudioDestinationNode) args[0] = gainFor(args[0]); }
            catch (error) { /* fall through to the untouched call */ }
            return original.apply(this, args);
        };
        hooks.wrapConnect = reroute(hooks.connect);
        // Disconnecting from the destination: undo the connection through our gain node, if there is one. A node
        // connected straight to the destination (before we hooked in) is disconnected from the destination itself.
        // Never creates a gain node.
        hooks.wrapDisconnect = function () {
            const args = Array.from(arguments);
            if (args[0] instanceof AudioDestinationNode) {
                const gain = hooks.byCtx.get(args[0].context);
                if (gain) {
                    const via = args.slice();
                    via[0] = gain;
                    try { return hooks.disconnect.apply(this, via); } catch (error) { /* not connected through our gain */ }
                }
            }
            return hooks.disconnect.apply(this, args);
        };
    }
    if (HTMLMediaElement.prototype.play !== hooks.wrapPlay) HTMLMediaElement.prototype.play = hooks.wrapPlay;
    if (AudioNode.prototype.connect !== hooks.wrapConnect) AudioNode.prototype.connect = hooks.wrapConnect;
    if (AudioNode.prototype.disconnect !== hooks.wrapDisconnect) AudioNode.prototype.disconnect = hooks.wrapDisconnect;
    return hooks;
}

// Re-installs a wrapper only where the browser's own function is back (never replaces someone else's wrapper).
function rehook(hooks) {
    if (HTMLMediaElement.prototype.play === hooks.play) HTMLMediaElement.prototype.play = hooks.wrapPlay;
    if (AudioNode.prototype.connect === hooks.connect) AudioNode.prototype.connect = hooks.wrapConnect;
    if (AudioNode.prototype.disconnect === hooks.disconnect) AudioNode.prototype.disconnect = hooks.wrapDisconnect;
}

// Mutes or scales one media element. The element's own volume (set by Discord) is remembered as its base; we play it
// at base x level, and notice when Discord sets a new volume (it no longer matches what we set).
function applyElement(hooks, element) {
    if (hooks.muted) {
        if (!element.muted) { element.muted = true; hooks.els.add(element); }
    } else if (hooks.els.has(element)) { element.muted = false; hooks.els.delete(element); }
    let entry = hooks.base.get(element);
    if (entry && element.volume !== entry.set) entry = null; // changed by Discord since
    if (!entry && hooks.level >= 1) return;                     // full level and never scaled: leave it alone
    if (!entry) { entry = {base: element.volume, set: element.volume}; hooks.base.set(element, entry); }
    element.volume = clamp(entry.base * hooks.level, 0, 1);
    entry.set = element.volume;
    if (hooks.level >= 1) { hooks.base.delete(element); hooks.touched.delete(element); } else hooks.touched.add(element);
}

function applyAll(hooks) {
    for (const gain of Array.from(hooks.gains)) {
        if (gain.context.state === "closed") hooks.gains.delete(gain); else gain.gain.value = hooks.muted ? 0 : hooks.level;
    }
    const elements = new Set([...document.querySelectorAll("audio, video"), ...hooks.els, ...hooks.touched]);
    for (const element of elements) applyElement(hooks, element);
    if (hooks.touched.size > 200) for (const element of Array.from(hooks.touched)) if (!element.isConnected && element.paused) hooks.touched.delete(element);
}

// Puts the browser functions and every element / gain back as they were.
function releaseHooks(hooks) {
    if (HTMLMediaElement.prototype.play === hooks.wrapPlay) HTMLMediaElement.prototype.play = hooks.play;
    if (AudioNode.prototype.connect === hooks.wrapConnect) AudioNode.prototype.connect = hooks.connect;
    if (AudioNode.prototype.disconnect === hooks.wrapDisconnect) AudioNode.prototype.disconnect = hooks.disconnect;
    for (const gain of hooks.gains) gain.gain.value = 1;
    for (const element of hooks.els) element.muted = false;
    for (const element of hooks.touched) {
        const entry = hooks.base.get(element);
        if (entry && element.volume === entry.set) element.volume = entry.base;
    }
    hooks.els.clear();
    hooks.touched.clear();
    hooks.base = new WeakMap();
}

// The running UsagePanel instance, if BetterDiscord has one (used only to take over the mute it used to own).
function usageInstance() {
    try { const addon = BdApi.Plugins.get("UsagePanel"); return addon && addon.instance && typeof addon.instance === "object" ? addon.instance : null; }
    catch (error) { return null; }
}

// ---- icons ---------------------------------------------------------------------------------------------------------

const SPEAKER = ["path", {d: "M1.8 5.4h2.1L6.9 3v8L3.9 8.6H1.8Z", class: "dc-speaker"}];
const ICONS = {
    logo: [["path", {d: "M2 4h6.2"}], ["path", {d: "M10.6 4H12"}], ["circle", {cx: 9.4, cy: 4, r: 1.3}], ["path", {d: "M2 10h1.6"}], ["path", {d: "M6 10h6"}], ["circle", {cx: 4.8, cy: 10, r: 1.3}]],
    chevron: [["path", {d: "M3.5 8.75 7 5.25l3.5 3.5"}]],
    caret: [["path", {d: "M5.25 3.5 8.75 7l-3.5 3.5"}]],
    speaker: [SPEAKER],
    soundLow: [SPEAKER, ["path", {d: "M9 5.2a2.6 2.6 0 0 1 0 3.6"}]],
    sound: [SPEAKER, ["path", {d: "M9 5.2a2.6 2.6 0 0 1 0 3.6"}], ["path", {d: "M10.6 3.6a4.8 4.8 0 0 1 0 6.8"}]],
    muted: [SPEAKER, ["path", {d: "M9.2 5.4l3.2 3.2"}], ["path", {d: "M12.4 5.4 9.2 8.6"}]],
    dock: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M8.8 2.3v9.4"}], ["path", {d: "M4.2 7h2.8"}], ["path", {d: "M5.8 5.6 7.2 7 5.8 8.4"}]],
    float: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M8.8 2.3v9.4"}], ["path", {d: "M7.2 7H4.4"}], ["path", {d: "M5.8 5.6 4.4 7l1.4 1.4"}]],
    split: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M7 2.3v9.4"}]],
    stack: [["rect", {x: 1.8, y: 2.3, width: 10.4, height: 9.4, rx: 1.6}], ["path", {d: "M1.8 8.4h10.4"}]],
};

// Small decorative inline icon (14x14, stroked with currentColor).
function icon(name) {
    const svg = svgEl("svg", {class: "dc-icon dc-icon-" + name, viewBox: "0 0 14 14", "aria-hidden": "true", focusable: "false"});
    for (const [tag, attrs] of ICONS[name]) svg.appendChild(svgEl(tag, attrs));
    return svg;
}

function svgEl(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const name in attrs || {}) node.setAttribute(name, String(attrs[name]));
    return node;
}

// ---- DOM helpers ----------------------------------------------------------------------------------------------------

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

// Updates `live` in place to match `next`, reusing existing nodes so focus, hover and a slider being dragged survive.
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

function clamp(value, low, high) { return Math.max(low, Math.min(high, value)); }

function num(value, fallback) { return typeof value === "number" && isFinite(value) ? value : fallback; }

// Sets a CSS variable only when it changes, so an unchanged re-render writes nothing to the DOM.
function setVar(node, name, value) { if (node.style.getPropertyValue(name) !== value) node.style.setProperty(name, value); }

const CSS = `
/* Every rule is scoped under .dc-root (most as ".dc-root .x") so nothing leaks out and so the reset below outranks
   Discord's and the theme's global button / input styles. Same glass, accent line and type as UsagePanel (.up-root)
   and HealthPanel (.hp-root), so the three read as a set. */
.dc-root {
  --dc-text: #ecf0f3; --dc-text-2: #b3bcc5; --dc-text-3: #838e99; --dc-line: rgba(255, 255, 255, 0.075);
  --dc-accent: var(--main-color, #2a9d8f); --dc-accent-hi: color-mix(in srgb, var(--dc-accent) 72%, white);
  --dc-green: #3fcf8e; --dc-green-t: #7fe0b3; --dc-red: #f2565c; --dc-red-t: #f78a8e;
  position: fixed; z-index: 2147483000; width: 260px; display: flex; flex-direction: column; overflow: hidden;
  box-sizing: border-box; color: var(--dc-text); user-select: none; -webkit-font-smoothing: antialiased;
  font: 12px/1.35 var(--main-font, "gg sans", "Helvetica Neue", Helvetica, Arial, sans-serif);
  font-variant-numeric: tabular-nums; letter-spacing: 0; text-align: left; transform-origin: top left;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.94), rgba(10, 13, 17, 0.94));
  border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 12px;
  box-shadow: 0 18px 44px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05); }
.dc-root::before { content: ""; position: absolute; top: 0; left: 14px; right: 14px; height: 1px; pointer-events: none; z-index: 1;
  background: linear-gradient(90deg, transparent, rgba(69, 194, 177, 0.75) 30%, rgba(124, 104, 230, 0.5) 72%, transparent); }
.dc-root.dc-muted::before { background: linear-gradient(90deg, transparent, rgba(242, 86, 92, 0.75) 30%, rgba(242, 86, 92, 0.3) 72%, transparent); }
.dc-root *, .dc-root *::before, .dc-root *::after { box-sizing: border-box; }
.dc-root.dc-dragging { opacity: 0.9; }
.dc-root button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
  font: inherit; color: inherit; -webkit-tap-highlight-color: transparent; }
.dc-root svg { display: block; flex: none; overflow: visible; }
.dc-root .dc-icon { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.dc-root .dc-icon .dc-speaker { fill: currentColor; }
.dc-root .dc-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* header */
.dc-root .dc-header { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 7px 8px 12px; cursor: grab;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015)); border-bottom: 1px solid var(--dc-line); }
.dc-root.dc-dragging .dc-header { cursor: grabbing; }
.dc-root .dc-title { flex: none; display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 13px; letter-spacing: 0.01em; }
.dc-root .dc-icon-logo { width: 13px; height: 13px; color: var(--dc-accent-hi); stroke-width: 1.5; }
.dc-root .dc-icon-logo circle { fill: currentColor; stroke: none; }
.dc-root .dc-chip { display: block; height: 20px; line-height: 20px; padding: 0 8px; border-radius: 10px; margin-left: auto;
  font-size: 10.5px; font-weight: 600; white-space: nowrap; color: var(--dc-text-2);
  background: rgba(255, 255, 255, 0.07); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1); }
.dc-root .dc-chip-on { color: var(--dc-green-t); background: rgba(63, 207, 142, 0.12); box-shadow: inset 0 0 0 1px rgba(63, 207, 142, 0.3); }
.dc-root .dc-chip-muted { color: var(--dc-red-t); background: rgba(242, 86, 92, 0.13); box-shadow: inset 0 0 0 1px rgba(242, 86, 92, 0.34); }
.dc-root .dc-toggle, .dc-root .dc-mode { flex: none; width: 22px; height: 22px; border-radius: 7px; color: var(--dc-text-3); transition: background-color 120ms ease, color 120ms ease; }
.dc-root .dc-mode.dc-mode-on { color: var(--dc-accent-hi); }
.dc-root .dc-toggle:hover, .dc-root .dc-mode:hover { color: var(--dc-text); background: rgba(255, 255, 255, 0.08); }
.dc-root .dc-toggle:active, .dc-root .dc-mode:active { background: rgba(255, 255, 255, 0.13); }
.dc-root.dc-attached { position: relative !important; left: auto !important; top: auto !important; right: auto !important;
  width: auto !important; max-width: none !important; max-height: none !important; z-index: auto !important; }
.dc-root.dc-attached .dc-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; max-height: none; }
.dc-root.dc-attached .dc-grip { display: none !important; }
.dc-root.dk-tab > :not(.dc-header) { display: none !important; }
.dc-root.dk-tab .dc-header { height: 36px; padding: 0 7px 0 12px; border-bottom: 0; cursor: pointer; }
.dc-root.dk-tab:hover .dc-header { background: linear-gradient(180deg, rgba(255, 255, 255, 0.09), rgba(255, 255, 255, 0.035)); }
.dc-root.dk-tab .dc-chip { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* body: one section per control group */
.dc-root .dc-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 4px 10px 12px;
  scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.16) transparent; }
.dc-root .dc-section { display: flex; flex-direction: column; gap: 8px; padding-top: 6px; }
.dc-root .dc-section + .dc-section { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--dc-line); }
.dc-root .dc-section.dc-folded { gap: 0; }
.dc-root .dc-section-head { justify-content: flex-start; gap: 5px; width: 100%; padding: 2px 3px; margin: 0 -1px; border-radius: 5px; color: var(--dc-accent-hi); }
.dc-root .dc-section-head:hover { background: rgba(255, 255, 255, 0.04); }
.dc-root .dc-section-head .dc-icon { width: 10px; height: 10px; stroke-width: 2; transition: transform 150ms ease; }
.dc-root .dc-section-head[aria-expanded="true"] .dc-icon { transform: rotate(90deg); }
.dc-root .dc-section-label { font-size: 10px; font-weight: 700; letter-spacing: 0.09em; text-transform: uppercase; line-height: 16px; }
.dc-root .dc-section-summary { margin-left: auto; font-size: 10.5px; font-weight: 600; color: var(--dc-text-3); }

/* look */
.dc-root .dc-color { -webkit-appearance: none; appearance: none; width: 18px; height: 18px; padding: 0; margin: 0 0 0 2px; border: 0; border-radius: 50%; cursor: pointer; background: none;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.35); }
.dc-root .dc-color::-webkit-color-swatch-wrapper { padding: 0; }
.dc-root .dc-color::-webkit-color-swatch { border: 0; border-radius: 50%; }
.dc-root .dc-color.dc-color-on { box-shadow: 0 0 0 1.5px #0b0f13, 0 0 0 3px rgba(255, 255, 255, 0.8); }
.dc-root .dc-look-group { display: flex; flex-direction: column; gap: 8px; }
.dc-root .dc-look-group + .dc-look-group { margin-top: 6px; padding-top: 8px; border-top: 1px solid var(--dc-line); }
.dc-root .dc-look-subhead { font-size: 10.5px; font-weight: 700; letter-spacing: 0.04em; color: var(--dc-text); padding: 0 2px; }
.dc-root .dc-look-color-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 2px; }
.dc-root .dc-look-color-wrap { display: inline-flex; align-items: center; gap: 7px; }
.dc-root .dc-look-hex { font-size: 10.5px; font-weight: 600; color: var(--dc-text-2); text-transform: lowercase; }
.dc-root .dc-look-toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 1px 2px; }
.dc-root .dc-look-toggle { padding: 2px; border-radius: 10px; }
.dc-root .dc-look-toggle-on .dc-switch { background: var(--dc-accent); }
.dc-root .dc-look-toggle-on .dc-switch::after { transform: translateX(12px); background: #fff; }
.dc-root .dc-look-select-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 2px; }
.dc-root .dc-select { height: 22px; padding: 0 6px; border-radius: 6px; font: inherit; font-size: 11px; color: var(--dc-text);
  background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.14); cursor: pointer; }
.dc-root .dc-select option { background: #13191f; color: #ecf0f3; }
.dc-root .dc-look-url-row { display: flex; flex-direction: column; gap: 3px; padding: 0 2px; }
.dc-root .dc-url-input { width: 100%; height: 24px; padding: 0 7px; border-radius: 6px; font: inherit; font-size: 11px; color: var(--dc-text);
  background: rgba(255, 255, 255, 0.07); border: 1px solid rgba(255, 255, 255, 0.13); outline: none; }
.dc-root .dc-url-input::placeholder { color: var(--dc-text-3); }
.dc-root .dc-url-input:focus { border-color: var(--dc-accent-hi); background: rgba(255, 255, 255, 0.1); }
.dc-root .dc-look-row { display: grid; grid-template-columns: 1fr auto; align-items: center; row-gap: 1px; padding: 0 2px; }
.dc-root .dc-look-label { font-size: 11.5px; color: var(--dc-text-2); white-space: nowrap; }
.dc-root .dc-look-value { font-size: 11px; font-weight: 700; color: var(--dc-text); white-space: nowrap; }
.dc-root .dc-look-row .dc-slider { grid-column: 1 / -1; width: 100%; }
.dc-root .dc-reset { align-self: flex-start; height: 24px; padding: 0 10px; margin: 2px 2px 0; border-radius: 7px; font-size: 11px; font-weight: 600; color: var(--dc-text-2);
  background: rgba(255, 255, 255, 0.06); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1); }
.dc-root .dc-reset:hover { color: var(--dc-text); background: rgba(255, 255, 255, 0.1); }
.dc-root .dc-reset.dc-reset-idle { opacity: 0.5; }

/* mute toggle: a wide button that says what it does */
.dc-root .dc-mute { justify-content: flex-start; gap: 10px; width: 100%; padding: 8px 10px; border-radius: 9px; color: var(--dc-text);
  background: rgba(255, 255, 255, 0.05); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.09); transition: background-color 120ms ease, box-shadow 120ms ease; }
.dc-root .dc-mute .dc-icon { width: 18px; height: 18px; color: var(--dc-green-t); }
.dc-root .dc-mute:hover { background: rgba(255, 255, 255, 0.085); }
.dc-root .dc-mute:active { background: rgba(255, 255, 255, 0.12); }
.dc-root .dc-mute.dc-mute-on { background: rgba(242, 86, 92, 0.14); box-shadow: inset 0 0 0 1px rgba(242, 86, 92, 0.45); }
.dc-root .dc-mute.dc-mute-on:hover { background: rgba(242, 86, 92, 0.2); }
.dc-root .dc-mute.dc-mute-on .dc-icon { color: #ff7b72; }
.dc-root .dc-mute-text { display: flex; flex-direction: column; min-width: 0; }
.dc-root .dc-mute-main { font-weight: 700; font-size: 12.5px; }
.dc-root .dc-mute-on .dc-mute-main { color: var(--dc-red-t); }
.dc-root .dc-mute-sub { font-size: 10.5px; color: var(--dc-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* volume slider */
.dc-root .dc-volume { display: flex; align-items: center; gap: 9px; padding: 0 2px; }
.dc-root .dc-volume-label { flex: none; display: inline-flex; color: var(--dc-text-2); }
.dc-root .dc-volume-label .dc-icon { width: 16px; height: 16px; }
.dc-root .dc-volume-muted .dc-volume-label { color: #ff7b72; }
.dc-root .dc-slider { -webkit-appearance: none; appearance: none; flex: 1 1 auto; min-width: 60px; height: 18px; margin: 0; padding: 0; background: none; cursor: pointer; outline: none; }
.dc-root .dc-slider::-webkit-slider-runnable-track { height: 5px; border-radius: 3px;
  background: linear-gradient(90deg, var(--dc-accent-hi) 0 var(--dc-fill, 100%), rgba(255, 255, 255, 0.12) var(--dc-fill, 100%) 100%); }
.dc-root .dc-volume-muted .dc-slider::-webkit-slider-runnable-track { background: linear-gradient(90deg, rgba(255, 255, 255, 0.32) 0 var(--dc-fill, 100%), rgba(255, 255, 255, 0.1) var(--dc-fill, 100%) 100%); }
.dc-root .dc-slider::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 14px; height: 14px; margin-top: -4.5px; border-radius: 50%;
  background: #eef2f4; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45), 0 2px 5px rgba(0, 0, 0, 0.5); transition: transform 120ms ease; }
.dc-root .dc-slider:hover::-webkit-slider-thumb, .dc-root .dc-slider:active::-webkit-slider-thumb { transform: scale(1.15); }
.dc-root .dc-slider:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 2px var(--dc-accent-hi), 0 2px 5px rgba(0, 0, 0, 0.5); }
.dc-root .dc-pct { flex: none; min-width: 44px; text-align: right; font-size: 13px; font-weight: 700; color: var(--dc-text); white-space: nowrap; }
.dc-root .dc-pct-sign { font-size: 10px; font-weight: 500; color: var(--dc-text-3); }
.dc-root .dc-volume-muted .dc-pct { color: var(--dc-text-3); }
.dc-root .dc-note { font-size: 10.5px; color: var(--dc-text-3); padding: 0 2px; }
.dc-root .dc-themes { display: flex; flex-direction: column; gap: 1px; margin: 0 -4px; }
.dc-root .dc-theme { justify-content: flex-start; gap: 10px; width: 100%; padding: 5px 6px; border-radius: 7px; transition: background-color 120ms ease; }
.dc-root .dc-theme:hover { background: rgba(255, 255, 255, 0.045); }
.dc-root .dc-theme:focus-visible { outline: 2px solid var(--dc-accent-hi); outline-offset: -2px; }
.dc-root .dc-theme-text { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; gap: 1px; }
.dc-root .dc-theme-name { font-size: 12px; font-weight: 600; color: var(--dc-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dc-root .dc-theme-on .dc-theme-name { color: var(--dc-text); }
.dc-root .dc-theme-meta { font-size: 10px; color: var(--dc-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dc-root .dc-switch { position: relative; flex: none; width: 28px; height: 16px; border-radius: 8px; background: rgba(255, 255, 255, 0.13); transition: background-color 150ms ease; }
.dc-root .dc-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: #c3ccd4;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35); transition: transform 150ms ease, background-color 150ms ease; }
.dc-root .dc-theme-on .dc-switch { background: var(--dc-accent); }
.dc-root .dc-theme-on .dc-switch::after { transform: translateX(12px); background: #fff; }
.dc-root .dc-look-note { color: var(--dc-text-2); }

/* collapsed: one 32 px round button docked in Discord's server header, like the Usage and Health circles. Sound on:
   accent ring and a speaker with waves for the level. Muted: red ring, red tint and a crossed-out speaker. */
.dc-root.dc-collapsed { width: 32px; height: 32px; min-width: 0; overflow: visible; background: none; border: 0; border-radius: 50%; box-shadow: none; }
.dc-root.dc-collapsed::before { display: none; }
/* sidebar hidden: the circle sits in the title bar at 24 px. Only the round button is drawn smaller, so its hover
   card keeps its full size (scaling the whole panel shrank the card too). */
html[data-cv-nosidebar] .dc-root.dc-collapsed { transform: none !important; width: 24px; height: 24px; -webkit-app-region: no-drag; }
html[data-cv-nosidebar] .dc-root.dc-collapsed .dc-orb { transform: scale(0.75); transform-origin: top left; }
.dc-root .dc-orb { position: absolute; inset: 0; width: 32px; height: 32px; border-radius: 50%; color: var(--dc-accent-hi); cursor: pointer;
  --dc-ring: color-mix(in srgb, var(--dc-accent-hi) 70%, transparent); --dc-glow: transparent;
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.94), rgba(10, 13, 17, 0.94)); border: 1.5px solid var(--dc-ring);
  box-shadow: 0 0 10px -1px var(--dc-glow), 0 6px 16px -6px rgba(0, 0, 0, 0.7), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  transition: border-color 160ms ease, box-shadow 160ms ease, background-color 120ms ease, color 120ms ease; animation: dc-orb-in 140ms ease-out; }
.dc-root .dc-orb:hover { background: linear-gradient(180deg, rgba(29, 37, 45, 0.96), rgba(15, 19, 24, 0.96)); }
.dc-root .dc-orb .dc-icon { width: 16px; height: 16px; stroke-width: 1.7; }
.dc-root .dc-orb.dc-orb-muted { color: #ff7b72; --dc-ring: rgba(242, 86, 92, 0.95); --dc-glow: rgba(242, 86, 92, 0.55);
  background: linear-gradient(180deg, rgba(62, 22, 26, 0.96), rgba(32, 12, 15, 0.96)); }
.dc-root .dc-orb.dc-orb-muted:hover { background: linear-gradient(180deg, rgba(80, 28, 33, 0.97), rgba(42, 15, 19, 0.97)); }
.dc-root .dc-orb.dc-orb-muted .dc-icon { stroke-width: 1.9; }
.dc-root .dc-orb:focus-visible { outline: 2px solid var(--dc-accent-hi); outline-offset: 2px; }
@keyframes dc-orb-in { from { opacity: 0; transform: scale(0.7); } }
/* sidebar hidden by ChannelPanes: the circles sit smaller in the title bar (ChannelPanes scales the other two the same way) */

/* hover / focus card beside the circle; never takes the pointer, so clicks go to the circle */
.dc-root .dc-card { position: absolute; left: var(--dc-card-x, -100px); top: var(--dc-card-y, 40px); width: max-content; max-width: min(300px, calc(100vw - 16px));
  overflow: hidden; pointer-events: none; visibility: hidden; opacity: 0; transform: translateY(-4px);
  background: linear-gradient(180deg, rgba(19, 25, 31, 0.96), rgba(10, 13, 17, 0.96)); border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 10px;
  box-shadow: 0 14px 36px -10px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s linear 120ms; }
.dc-root.dc-card-above .dc-card { transform: translateY(4px); }
.dc-root .dc-orb:hover ~ .dc-card, .dc-root .dc-orb:focus-visible ~ .dc-card { visibility: visible; opacity: 1; transform: none;
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s; }
.dc-root .dc-card-head { display: flex; align-items: center; gap: 12px; padding: 7px 10px 7px 11px; border-bottom: 1px solid var(--dc-line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.015)); }
.dc-root .dc-card-body { padding: 6px 11px 8px; display: flex; flex-direction: column; gap: 2px; }
.dc-root .dc-card-line { font-size: 12px; font-weight: 600; color: var(--dc-text); line-height: 18px; }
.dc-root .dc-card-hint { font-size: 10.5px; color: var(--dc-text-3); line-height: 16px; }

/* resize grip: a small triangle of dots */
.dc-root .dc-grip { position: absolute; right: 0; bottom: 0; width: 18px; height: 18px; cursor: nwse-resize; color: rgba(255, 255, 255, 0.26); }
.dc-root .dc-grip::before { content: ""; position: absolute; right: 4px; bottom: 4px; width: 2px; height: 2px; border-radius: 1px; background: currentColor;
  box-shadow: -4px 0 0 currentColor, 0 -4px 0 currentColor, -8px 0 0 currentColor, -4px -4px 0 currentColor, 0 -8px 0 currentColor; }
.dc-root .dc-grip:hover { color: var(--dc-accent-hi); }

.dc-root :focus { outline: none; }
.dc-root :focus-visible { outline: 2px solid var(--dc-accent-hi); outline-offset: -2px; }
.dc-root .dc-header:focus-visible { outline-offset: -3px; border-radius: 11px 11px 0 0; }
@media (prefers-reduced-motion: reduce) {
  .dc-root, .dc-root *, .dc-root *::before, .dc-root *::after { transition: none !important; animation: none !important; }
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
