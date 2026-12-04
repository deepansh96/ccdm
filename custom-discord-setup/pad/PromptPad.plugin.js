/**
 * @name PromptPad
 * @author CCDM
 * @version 1.0.1
 * @description A calm, minimal place to write long prompts. A pencil button in the title bar (or Cmd+Shift+O) opens a quiet writing sheet over a softly dimmed Discord. Text is saved as you type, in a few separate pages; Copy, or Send to message box to drop it into the open channel's box for review. Makes no network requests.
 */

const IS_MAC = /Mac/.test(navigator.platform || navigator.userAgent);
const TOGGLE_KEY = "KeyO";       // Cmd+Shift+O (Ctrl+Shift+O elsewhere): Discord binds nothing to it
const SAVE_MS = 300;             // autosave after this pause in typing
const CHROME_IDLE_MS = 2200;     // the top/bottom strips fade out after the mouse rests this long
const NOTE_MS = 1600, UNDO_MS = 6000;
const SIZES = [14, 15, 16, 17, 18, 19, 20, 22];
const DEFAULT_SIZE = 17;
const MAX_PAGES = 12;
const INDENT = "    ";
const TITLE_BAR_H = 27;          // the title bar's buttons sit at y 5..27
const BUTTON_X = 176;            // right of ChannelPanes' sidebar toggle (left 146, 26 wide) with a 4 px gap
const CIRCLES = ".dc-root.dc-collapsed, .hp-root.hp-collapsed, .up-root.up-collapsed";
const PANELS = ".dc-root, .hp-root, .up-root";
const BAR_X = 180, BAR_SLOT = 30; // with the sidebar hidden the panels keep one 30 px title-bar slot each from x 180, collapsed or not
const PLACE_MS = 5000;           // safety re-check of the button spot (the observers catch the usual changes at once)

module.exports = class PromptPad {
    constructor() {
        this.onToggleKey = event => this.toggleKey(event);
        this.onGuardKey = event => this.guardKey(event);
        this.onGuardStop = event => { if (this.isOpen && this.overlay.contains(event.target)) event.stopImmediatePropagation(); };
        this.onGuardDrag = event => this.guardDrag(event);
        this.onFocusIn = event => this.focusIn(event);
        this.onUnload = () => this.flush();
        this.onResize = () => this.placeSoon();
    }

    start() {
        if (this.button || this.overlay || this.placeTimer) this.stop(); // started twice: undo the first one fully
        this.isOpen = false;
        this.buttonX = null;
        this.data = cleanData(BdApi.Data.load("PromptPad", "pad"));
        BdApi.DOM.addStyle("PromptPad", CSS);
        this.build();
        window.addEventListener("keydown", this.onToggleKey, true);
        window.addEventListener("beforeunload", this.onUnload);
        window.addEventListener("resize", this.onResize);
        // Re-place when the sidebar is hidden / shown or a panel comes or goes (they live directly in <body>).
        this.attrObserver = new MutationObserver(() => this.placeSoon());
        this.attrObserver.observe(document.documentElement, {attributes: true, attributeFilter: ["data-cv-nosidebar"]});
        this.attrObserver.observe(document.body, {childList: true});
        this.placeTimer = setInterval(() => { if (!document.hidden) this.place(); }, PLACE_MS);
        this.place();
    }

    stop() {
        if (this.isOpen) this.close(true);
        this.flush();
        clearTimeout(this.saveTimer); clearTimeout(this.chromeTimer); clearTimeout(this.noteTimer);
        clearInterval(this.placeTimer);
        if (this.placeRaf) cancelAnimationFrame(this.placeRaf);
        this.saveTimer = this.chromeTimer = this.noteTimer = this.placeTimer = this.placeRaf = 0;
        if (this.attrObserver) this.attrObserver.disconnect();
        this.attrObserver = null;
        window.removeEventListener("keydown", this.onToggleKey, true);
        window.removeEventListener("beforeunload", this.onUnload);
        window.removeEventListener("resize", this.onResize);
        this.guards(false);
        if (this.button) this.button.remove();
        if (this.overlay) this.overlay.remove();
        this.button = this.overlay = this.text = null;
        this.buttonX = null; // a restarted button starts at the CSS default, so place() must write its spot again
        this.undo = null;
        BdApi.DOM.removeStyle("PromptPad");
    }

    // ---- DOM ------------------------------------------------------------------------------------------------
    build() {
        const keys = IS_MAC ? "Cmd+Shift+O" : "Ctrl+Shift+O";
        this.button = el("button", "pp-button");
        this.button.type = "button";
        this.button.title = "Prompt pad (" + keys + ")";
        this.button.setAttribute("aria-label", this.button.title);
        this.button.appendChild(icon("pencil"));
        this.button.addEventListener("click", () => this.toggle());
        document.body.appendChild(this.button);

        const o = this.overlay = el("div", "pp-overlay");
        o.setAttribute("role", "dialog");
        o.setAttribute("aria-modal", "true");
        o.setAttribute("aria-label", "Prompt pad");
        const dim = el("div", "pp-dim");
        const drag = el("div", "pp-drag"); // the window can still be dragged by its title bar while the pad is open
        const sheet = this.sheet = el("div", "pp-sheet");
        const top = el("div", "pp-top");
        this.pagesEl = el("div", "pp-pages");
        top.appendChild(this.pagesEl);
        const text = this.text = document.createElement("textarea");
        text.className = "pp-text";
        text.placeholder = "Write your prompt…";
        text.spellcheck = true;
        text.setAttribute("autocomplete", "off");
        text.setAttribute("aria-label", "Prompt text");
        text.addEventListener("input", () => this.changed());
        text.addEventListener("scroll", () => this.saveSoon());
        const foot = el("div", "pp-foot");
        this.countEl = el("span", "pp-count");
        const size = el("div", "pp-size");
        size.append(iconButton("size-down", "Smaller text", "minus"), el("span", "pp-size-label", "Aa"), iconButton("size-up", "Larger text", "plus"));
        const sendKeys = IS_MAC ? "⌘↵" : "Ctrl+Enter";
        const send = textButton("send", "Send to message box", "pp-primary");
        send.title = "Put the text into the open channel's message box (" + (IS_MAC ? "Cmd+Enter" : "Ctrl+Enter") + "); the selection only, if there is one";
        send.appendChild(el("span", "pp-kbd", sendKeys));
        const copy = textButton("copy", "Copy");
        copy.title = "Copy the page, or the selection (" + (IS_MAC ? "Cmd+Shift+C" : "Ctrl+Shift+C") + ")";
        const clear = textButton("clear", "Clear page");
        foot.append(this.countEl, size, el("span", "pp-gap"), clear, copy, send);
        this.noteEl = el("div", "pp-note");
        this.noteEl.setAttribute("role", "status");
        sheet.append(top, text, foot, this.noteEl);
        o.append(dim, drag, sheet);
        o.addEventListener("pointerdown", event => { this.downOnDim = event.target === dim; });
        o.addEventListener("click", event => {
            if (event.target === dim && this.downOnDim) { this.close(); return; }
            const btn = event.target.closest && event.target.closest("[data-act]");
            if (btn && o.contains(btn)) this.act(btn.getAttribute("data-act"), btn);
        });
        o.addEventListener("mousemove", event => this.mouseMoved(event));
        o.addEventListener("mouseleave", () => this.chromeSoon(400));
        document.body.appendChild(o);
        this.applySize();
    }

    // Title bar spot: right of ChannelPanes' sidebar toggle; when the sidebar is hidden the Controls / Health /
    // Usage circles move into the title bar, so step past any of them that would overlap.
    place() {
        if (!this.button) return;
        const toggle = document.querySelector(".cp-sidebar-toggle");
        const t = toggle && toggle.getBoundingClientRect();
        let x = t && t.width ? Math.round(t.right + 4) : BUTTON_X;
        // Sidebar hidden: past every panel's slot, collapsed or not, so expanding / collapsing one never moves this button.
        if (document.documentElement.hasAttribute("data-cv-nosidebar")) {
            const panels = document.querySelectorAll(PANELS).length;
            if (panels) x = Math.max(x, BAR_X + BAR_SLOT * panels);
        }
        const circles = [...document.querySelectorAll(CIRCLES)].map(n => n.getBoundingClientRect()).filter(r => r.width && r.top < TITLE_BAR_H && r.bottom > 5).sort((a, b) => a.left - b.left);
        for (const r of circles) if (r.right > x - 2 && r.left < x + 28) x = Math.round(r.right + 6);
        if (this.buttonX !== x) { this.buttonX = x; this.button.style.setProperty("left", x + "px", "important"); }
    }

    placeSoon() {
        if (this.placeRaf) return;
        this.placeRaf = requestAnimationFrame(() => { this.placeRaf = 0; this.place(); });
    }

    // ---- open / close ----------------------------------------------------------------------------------------
    toggle() { if (this.isOpen) this.close(); else this.open(); }

    open() {
        if (this.isOpen || !this.overlay) return;
        this.isOpen = true;
        this.before = document.activeElement;
        this.load();
        this.overlay.classList.add("pp-open");
        this.overlay.classList.remove("pp-chrome");
        this.guards(true);
        this.focusText(true);
    }

    close(quiet) {
        if (!this.isOpen) return;
        this.flush();
        this.isOpen = false;
        this.guards(false);
        this.overlay.classList.remove("pp-open", "pp-chrome");
        clearTimeout(this.chromeTimer);
        this.hideNote();
        this.undo = null;
        if (this.text && document.activeElement === this.text) this.text.blur();
        const back = this.before;
        this.before = null;
        if (!quiet && back && back !== document.body && back.isConnected && typeof back.focus === "function") { try { back.focus({preventScroll: true}); } catch (error) { /* nothing to return to */ } }
    }

    guards(on) {
        const f = on ? "addEventListener" : "removeEventListener";
        if (on === !!this.guarded) return;
        this.guarded = on;
        for (const type of ["keydown", "keyup", "keypress"]) window[f](type, this.onGuardKey, true);
        // (input events are left alone: stopping them at the window would also hide them from the text area)
        for (const type of ["paste", "copy", "cut", "wheel"]) window[f](type, this.onGuardStop, true);
        for (const type of ["dragenter", "dragover", "dragleave", "drop"]) window[f](type, this.onGuardDrag, true);
        document[f]("focusin", this.onFocusIn, true);
    }

    focusText(restore) {
        const t = this.text, page = this.page();
        if (!t) return;
        t.focus({preventScroll: true});
        if (restore && page) {
            const len = t.value.length;
            t.setSelectionRange(Math.min(page.start, len), Math.min(page.end, len));
            t.scrollTop = page.scroll || 0;
        }
    }

    // ---- keys and focus while open ---------------------------------------------------------------------------
    // Everything typed while the pad is open is ours: stop it at the window (capture) so Discord's shortcuts,
    // its "type anywhere" and other plugins' document listeners never see it. Default actions (typing, native
    // undo, copy/paste) still happen in the text area.
    guardKey(event) {
        if (!this.isOpen) return;
        event.stopImmediatePropagation(); // window listeners registered before ours still run (ChannelPanes skips its own while the pad is open)
        if (event.type !== "keydown") return;
        const inside = this.overlay.contains(event.target);
        if (!inside) { event.preventDefault(); this.focusText(false); return; }
        const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (event.key === "Escape" && !event.isComposing) { event.preventDefault(); this.close(); return; }
        if (mod && !event.shiftKey && !event.altKey && event.key === "Enter") { event.preventDefault(); this.send(); return; }
        if (mod && event.shiftKey && !event.altKey && event.code === "KeyC") { event.preventDefault(); this.copy(true); return; }
        if (event.target === this.text && event.key === "Tab" && !mod && !event.altKey && !event.isComposing) { event.preventDefault(); this.indent(event.shiftKey); return; }
        if (event.target === this.text && !event.metaKey && !event.ctrlKey && event.key.length === 1) this.chromeSoon(0); // typing hides the strips
    }

    guardDrag(event) {
        if (!this.isOpen) return;
        const types = event.dataTransfer && event.dataTransfer.types;
        const files = !!types && Array.prototype.includes.call(types, "Files");
        if (!files && this.overlay.contains(event.target)) { event.stopImmediatePropagation(); return; } // text dragged inside the pad
        if (!files) return;
        // Files are not text: keep them from Discord's upload overlay while the pad covers the window.
        event.stopImmediatePropagation();
        event.preventDefault();
        if (event.dataTransfer && event.type !== "drop") event.dataTransfer.dropEffect = "none";
    }

    // Something outside took focus while the pad covers the window (nothing out there is reachable by mouse):
    // give it back to the text.
    focusIn(event) {
        if (!this.isOpen || this.overlay.contains(event.target)) return;
        setTimeout(() => { if (this.isOpen && !this.overlay.contains(document.activeElement)) this.focusText(false); }, 0);
    }

    toggleKey(event) {
        const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (!mod || !event.shiftKey || event.altKey || event.code !== TOGGLE_KEY || event.repeat) return;
        event.preventDefault();
        event.stopPropagation();
        this.toggle();
    }

    // ---- quiet chrome ----------------------------------------------------------------------------------------
    mouseMoved(event) {
        const last = this.lastMouse;
        this.lastMouse = [event.clientX, event.clientY];
        if (last && Math.abs(last[0] - event.clientX) + Math.abs(last[1] - event.clientY) < 3) return;
        this.overlay.classList.add("pp-chrome");
        this.chromeSoon(CHROME_IDLE_MS);
    }

    chromeSoon(ms) {
        clearTimeout(this.chromeTimer);
        const hide = () => {
            if (!this.overlay) return;
            if (this.overlay.querySelector(".pp-top:hover, .pp-foot:hover")) { this.chromeTimer = setTimeout(hide, 600); return; }
            this.overlay.classList.remove("pp-chrome");
        };
        if (ms <= 0) hide(); else this.chromeTimer = setTimeout(hide, ms);
    }

    // ---- pages -----------------------------------------------------------------------------------------------
    page() { return this.data.pages.find(p => p.id === this.data.current) || this.data.pages[0]; }

    load() {
        const page = this.page();
        this.data.current = page.id;
        this.text.value = page.text;
        this.renderPages();
        this.renderCount();
    }

    keepCaret() {
        const page = this.page(), t = this.text;
        if (!page || !t) return;
        page.text = t.value;
        page.start = t.selectionStart; page.end = t.selectionEnd; page.scroll = Math.round(t.scrollTop);
    }

    switchTo(id) {
        if (id === this.data.current) { this.focusText(false); return; }
        this.keepCaret();
        this.data.current = id;
        this.load();
        this.save();
        this.focusText(true);
    }

    newPage() {
        if (this.data.pages.length >= MAX_PAGES) { this.note("Up to " + MAX_PAGES + " pages"); return; }
        this.undo = null; // an older Undo would now restore past the page limit
        this.hideNote();
        this.keepCaret();
        const page = blankPage();
        this.data.pages.splice(this.data.pages.indexOf(this.page()) + 1, 0, page);
        this.data.current = page.id;
        this.load();
        this.save();
        this.focusText(true);
    }

    deletePage(id) {
        this.keepCaret();
        const index = this.data.pages.findIndex(p => p.id === id);
        if (index < 0) return;
        const [page] = this.data.pages.splice(index, 1);
        const wasCurrent = page.id === this.data.current;
        if (!this.data.pages.length) this.data.pages.push(blankPage());
        if (wasCurrent || !this.page()) this.data.current = (this.data.pages[Math.min(index, this.data.pages.length - 1)] || this.data.pages[0]).id;
        this.undo = {kind: "page", page, index, current: wasCurrent};
        this.load();
        this.save();
        this.focusText(true);
        this.note("Page deleted", "Undo");
    }

    clearPage() {
        const t = this.text;
        if (!t.value) { this.focusText(false); return; }
        this.undo = {kind: "clear", id: this.page().id, text: t.value};
        t.focus({preventScroll: true});
        t.select();
        if (!document.execCommand("delete")) { t.value = ""; this.changed(); } // execCommand keeps Cmd+Z working
        this.note("Page cleared", "Undo");
    }

    undoLast() {
        const u = this.undo;
        this.undo = null;
        this.hideNote();
        if (!u) return;
        if (u.kind === "page") {
            if (this.data.pages.length >= MAX_PAGES && !(this.data.pages.length === 1 && !this.data.pages[0].text)) { this.note("Up to " + MAX_PAGES + " pages"); return; }
            this.keepCaret();
            const only = this.data.pages.length === 1 && !this.data.pages[0].text;
            if (only) this.data.pages = [];
            this.data.pages.splice(Math.min(u.index, this.data.pages.length), 0, u.page);
            if (u.current || only) this.data.current = u.page.id;
            this.load();
            this.save();
            this.focusText(true);
        } else if (u.kind === "clear") {
            if (this.page().id !== u.id) this.switchTo(u.id);
            const t = this.text;
            t.focus({preventScroll: true});
            t.select();
            if (!document.execCommand("insertText", false, u.text)) { t.value = u.text; this.changed(); }
            t.setSelectionRange(t.value.length, t.value.length);
        }
    }

    renderPages() {
        const box = this.pagesEl;
        box.textContent = "";
        const many = this.data.pages.length > 1;
        if (many) for (const p of this.data.pages) {
            const item = el("div", "pp-page" + (p.id === this.data.current ? " pp-current" : ""));
            const name = el("button", "pp-page-name", pageTitle(p.text));
            name.type = "button";
            name.setAttribute("data-act", "page");
            name.setAttribute("data-id", p.id);
            name.title = pageTitle(p.text, 120);
            const del = iconButton("delete-page", "Delete this page", "close");
            del.setAttribute("data-id", p.id);
            item.append(name, del);
            box.appendChild(item);
        }
        const add = textButton("new-page", many ? "" : "New page", "pp-new");
        add.prepend(icon("plus"));
        add.title = "New page";
        add.setAttribute("aria-label", "New page");
        box.appendChild(add);
    }

    // ---- text ------------------------------------------------------------------------------------------------
    changed() {
        const page = this.page();
        page.text = this.text.value;
        this.renderCount();
        this.saveSoon();
        if (this.data.pages.length > 1) {
            const name = this.pagesEl.querySelector('.pp-current .pp-page-name');
            if (name) { const title = pageTitle(page.text); if (name.textContent !== title) { name.textContent = title; name.title = pageTitle(page.text, 120); } }
        }
    }

    renderCount() {
        const {words, chars} = countText(this.text.value);
        this.countEl.textContent = words.toLocaleString() + (words === 1 ? " word" : " words") + " · " + chars.toLocaleString() + (chars === 1 ? " character" : " characters");
    }

    insert(text) {
        const t = this.text;
        t.focus({preventScroll: true});
        if (!document.execCommand("insertText", false, text)) { t.setRangeText(text, t.selectionStart, t.selectionEnd, "end"); this.changed(); }
    }

    // Tab inserts spaces; with several lines selected, Tab / Shift+Tab indent or outdent them.
    indent(out) {
        const t = this.text, v = t.value, s = t.selectionStart, e = t.selectionEnd;
        const multi = s !== e && v.slice(s, e).includes("\n");
        if (!out && !multi) { this.insert(INDENT); return; }
        const from = s === 0 ? 0 : v.lastIndexOf("\n", s - 1) + 1; // lastIndexOf(…, -1) would search from 0
        let to = v.indexOf("\n", e > s && v[e - 1] === "\n" ? e - 1 : e);
        if (to < 0) to = v.length;
        const block = v.slice(from, to);
        const next = block.split("\n").map(line => out ? line.replace(/^( {1,4}|\t)/, "") : INDENT + line).join("\n");
        if (next === block) return;
        t.setSelectionRange(from, to);
        this.insert(next);
        if (multi) t.setSelectionRange(from, from + next.length);
        else { const moved = next.length - block.length; t.setSelectionRange(Math.max(from, s + moved), Math.max(from, e + moved)); }
    }

    selected() {
        const t = this.text;
        return t.selectionStart !== t.selectionEnd ? t.value.slice(t.selectionStart, t.selectionEnd) : "";
    }

    // ---- saving ----------------------------------------------------------------------------------------------
    saveSoon() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => { this.saveTimer = 0; this.save(); }, SAVE_MS);
    }

    save() {
        if (this.isOpen) this.keepCaret();
        try { BdApi.Data.save("PromptPad", "pad", this.data); } catch (error) { console.error("[PromptPad] save failed", error); }
    }

    flush() {
        if (!this.data || !this.text) return;
        clearTimeout(this.saveTimer);
        this.saveTimer = 0;
        if (this.isOpen) this.keepCaret();
        this.save();
    }

    applySize() {
        if (!SIZES.includes(this.data.size)) this.data.size = DEFAULT_SIZE;
        this.overlay.style.setProperty("--pp-size", this.data.size + "px");
    }

    setSize(step) {
        const i = SIZES.indexOf(this.data.size), next = SIZES[Math.max(0, Math.min(SIZES.length - 1, i + step))];
        if (next === this.data.size) return;
        this.data.size = next;
        this.applySize();
        this.save();
    }

    // ---- getting the text out --------------------------------------------------------------------------------
    copy(all) {
        const part = all ? "" : this.selected();
        const text = part || this.text.value;
        if (!text) { this.note("Nothing to copy"); return; }
        this.note(copyText(text, this.text) ? (part ? "Selection copied" : "Copied") : "Could not copy");
    }

    // Fills the main chat's message box (not sending): Discord's own INSERT_TEXT event, aimed at the main chat's
    // dispatch group so it can never land in a ChannelPanes pane. Checked afterwards; if the box did not take
    // the text, it goes to the clipboard instead.
    send() {
        const text = this.selected() || this.text.value;
        if (!text.trim()) { this.note("Nothing to send yet"); return; }
        const target = mainChatBox();
        if (!target) { this.close(true); this.fallback(text, "No message box is open"); return; }
        // Checked in Discord's editor model right away (before anyone can press Enter), else in the box a moment later.
        const editor = slateEditor(target.box);
        const before = {model: editor ? editorText(editor) : null, dom: boxText(target.box)};
        this.close(true);
        let ok = false;
        try { target.group.emitter.emit("INSERT_TEXT", {plainText: text}); ok = true; } catch (error) { console.error("[PromptPad] insert failed", error); }
        if (ok && editor && landed(before.model, editorText(editor), text)) ok = "model";
        try { target.group.emitter.emit("TEXTAREA_FOCUS"); } catch (error) { /* focus below */ }
        if (!target.box.contains(document.activeElement)) { try { target.box.focus(); } catch (error) { /* nothing */ } }
        if (ok === "model") return;
        setTimeout(() => {
            const took = ok && ((editor && landed(before.model, editorText(editor), text)) || landed(before.dom, boxText(target.box), text));
            if (!took) this.fallback(text, "Could not fill the message box");
        }, 250);
    }

    fallback(text, why) {
        const copied = copyText(text, null);
        BdApi.UI.showToast(why + (copied ? ", so the text is on your clipboard" : ""), {type: copied ? "info" : "error"});
    }

    act(act, btn) {
        if (act === "send") this.send();
        else if (act === "copy") this.copy(false);
        else if (act === "clear") this.clearPage();
        else if (act === "new-page") this.newPage();
        else if (act === "page") this.switchTo(btn.getAttribute("data-id"));
        else if (act === "delete-page") this.deletePage(btn.getAttribute("data-id"));
        else if (act === "undo") this.undoLast();
        else if (act === "size-down") { this.setSize(-1); this.focusText(false); }
        else if (act === "size-up") { this.setSize(1); this.focusText(false); }
        if (act !== "send" && act !== "page" && act !== "new-page" && act !== "delete-page" && act !== "undo" && this.isOpen && document.activeElement !== this.text) this.focusText(false);
    }

    note(text, action) {
        const n = this.noteEl;
        n.textContent = "";
        n.appendChild(el("span", null, text));
        if (action) n.appendChild(textButton("undo", action, "pp-note-act"));
        n.classList.add("pp-show");
        clearTimeout(this.noteTimer);
        this.noteTimer = setTimeout(() => { this.hideNote(); if (action) this.undo = null; }, action ? UNDO_MS : NOTE_MS);
    }

    hideNote() {
        clearTimeout(this.noteTimer);
        if (this.noteEl) this.noteEl.classList.remove("pp-show");
    }
};

// ---- helpers --------------------------------------------------------------------------------------------------
function blankPage() { return {id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: "", start: 0, end: 0, scroll: 0}; }

function cleanData(raw) {
    const data = {pages: [], current: null, size: DEFAULT_SIZE};
    if (raw && typeof raw === "object") {
        const seen = new Set();
        for (const p of Array.isArray(raw.pages) ? raw.pages : []) {
            if (!p || typeof p.text !== "string" || typeof p.id !== "string" || seen.has(p.id)) continue;
            seen.add(p.id);
            const n = v => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
            data.pages.push({id: p.id, text: p.text, start: n(p.start), end: n(p.end), scroll: n(p.scroll)});
            if (data.pages.length >= MAX_PAGES) break;
        }
        if (SIZES.includes(raw.size)) data.size = raw.size;
        if (data.pages.some(p => p.id === raw.current)) data.current = raw.current;
    }
    if (!data.pages.length) data.pages.push(blankPage());
    if (!data.current) data.current = data.pages[0].id;
    return data;
}

function pageTitle(text, max = 40) {
    const line = (text.split("\n").find(l => l.trim()) || "").trim().replace(/\s+/g, " ");
    if (!line) return "Empty page";
    return line.length > max ? line.slice(0, max - 1).trimEnd() + "…" : line;
}

function countText(text) {
    const trimmed = text.trim();
    return {words: trimmed ? trimmed.split(/\s+/).length : 0, chars: text.length};
}

// The main chat (not a ChannelPanes pane): its message box and the dispatch group its box listens on.
function mainChatBox() {
    const main = [...document.querySelectorAll('main[class*="chatContent"]')].find(m => !m.closest(".cp-root") && m.getBoundingClientRect().width > 0);
    if (!main) return null;
    const box = main.querySelector('[role="textbox"][contenteditable="true"]') || main.parentElement && main.parentElement.querySelector('form [role="textbox"][contenteditable="true"]');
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

// The box's text as typed: emoji and mentions are images whose alt text is what was written.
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

// Discord's message box editor (Slate) behind a box element, if it can be found.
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
    const read = node => typeof node.text === "string" ? node.text : Array.isArray(node.children) ? node.children.map(read).join("") : "";
    return editor.children.map(read).join("\n");
}

// Did the box take the text? Compare whitespace-free text, so line breaks rendered as separate lines count.
// The box changed and now holds the start of the text (it may have replaced a longer selection, so no length test).
function landed(before, after, text) {
    const squash = s => String(s || "").replace(/\s+/g, "");
    const want = squash(text).slice(0, 60), a = squash(after);
    return a !== squash(before) && a.includes(want);
}

function copyText(text, area) {
    try { if (typeof DiscordNative !== "undefined" && DiscordNative.clipboard && typeof DiscordNative.clipboard.copy === "function") { DiscordNative.clipboard.copy(text); return true; } } catch (error) { /* next way */ }
    try {
        const t = document.createElement("textarea");
        t.value = text;
        t.setAttribute("readonly", "");
        t.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
        document.body.appendChild(t);
        const keep = document.activeElement, s = area && area.selectionStart, e = area && area.selectionEnd;
        t.select();
        const ok = document.execCommand("copy");
        t.remove();
        if (keep && keep.focus) keep.focus({preventScroll: true});
        if (area && keep === area) area.setSelectionRange(s, e);
        if (ok) return true;
    } catch (error) { /* next way */ }
    try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text); return true; } } catch (error) { /* none left */ }
    return false;
}

function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
}

function textButton(act, label, cls) {
    const b = el("button", "pp-btn" + (cls ? " " + cls : ""), label);
    b.type = "button";
    b.setAttribute("data-act", act);
    return b;
}

function iconButton(act, label, name) {
    const b = el("button", "pp-icon-btn");
    b.type = "button";
    b.setAttribute("data-act", act);
    b.title = label;
    b.setAttribute("aria-label", label);
    b.appendChild(icon(name));
    return b;
}

const ICONS = {
    pencil: '<path d="M10.6 2.9l2.5 2.5-7.4 7.4-3.2.7.7-3.2z"/><path d="M9.2 4.3l2.5 2.5"/>',
    plus: '<path d="M8 3.5v9M3.5 8h9"/>',
    minus: '<path d="M3.5 8h9"/>',
    close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
};

function icon(name) {
    const span = el("span", "pp-icon");
    span.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + "</svg>";
    return span;
}

const CSS = `
.pp-button { position: fixed; top: 5px; left: ${BUTTON_X}px; z-index: 2147482000; width: 26px; height: 22px; padding: 0; border: 0; border-radius: 6px;
  display: flex; align-items: center; justify-content: center; background: transparent; color: var(--interactive-normal, #b5bac1); cursor: pointer;
  -webkit-app-region: no-drag; transition: background-color .15s ease, color .15s ease; }
.pp-button:hover { background: rgba(255, 255, 255, 0.1); color: var(--interactive-hover, #fff); }
.pp-button:focus-visible { outline: 2px solid var(--main-color, #2a9d8f); outline-offset: 1px; }
.pp-button .pp-icon { display: flex; width: 15px; height: 15px; }
.pp-button .pp-icon svg { width: 15px; height: 15px; }

.pp-overlay { position: fixed; inset: 0; z-index: 2147483500; display: none; -webkit-app-region: no-drag;
  --pp-ink: rgba(234, 231, 225, 0.88); --pp-soft: rgba(222, 228, 232, 0.5); --pp-faint: rgba(222, 228, 232, 0.28); --pp-accent: var(--main-color, #2a9d8f); }
.pp-overlay.pp-open { display: block; }
.pp-dim { position: absolute; inset: 0; background: rgba(6, 9, 12, 0.36); -webkit-backdrop-filter: blur(14px) saturate(0.9); backdrop-filter: blur(14px) saturate(0.9);
  animation: pp-fade .28s ease-out both; }
.pp-drag { position: absolute; top: 0; left: 0; right: 0; height: 30px; -webkit-app-region: drag; }
.pp-sheet { position: absolute; left: 50%; top: max(48px, 6vh); bottom: max(32px, 6vh); width: min(760px, calc(100vw - 48px)); transform: translateX(-50%);
  display: flex; flex-direction: column; border-radius: 20px; overflow: hidden;
  background: radial-gradient(120% 50% at 50% 0%, rgba(42, 157, 143, 0.07), transparent 70%), linear-gradient(180deg, rgba(27, 32, 36, 0.8), rgba(18, 22, 25, 0.84));
  background: radial-gradient(120% 50% at 50% 0%, color-mix(in srgb, var(--pp-accent) 8%, transparent), transparent 70%), linear-gradient(180deg, rgba(27, 32, 36, 0.8), rgba(18, 22, 25, 0.84));
  box-shadow: 0 40px 100px rgba(0, 0, 0, 0.42), 0 8px 24px rgba(0, 0, 0, 0.18), inset 0 0 0 1px rgba(255, 255, 255, 0.04), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  -webkit-backdrop-filter: blur(30px) saturate(1.15); backdrop-filter: blur(30px) saturate(1.15); animation: pp-rise .34s cubic-bezier(.2, .75, .25, 1) both; }
.pp-text { flex: 1 1 auto; min-height: 0; width: 100%; box-sizing: border-box; margin: 0; resize: none; border: 0; outline: 0; background: transparent;
  color: var(--pp-ink); caret-color: var(--pp-accent); padding: 72px max(40px, calc((100% - 600px) / 2)) 88px;
  font: 400 var(--pp-size, 17px)/1.68 -apple-system, BlinkMacSystemFont, "SF Pro Text", var(--main-font, "gg sans"), "Helvetica Neue", sans-serif;
  letter-spacing: 0.003em; word-spacing: 0.02em; overflow-y: auto; overflow-wrap: break-word; white-space: pre-wrap; tab-size: 4;
  -webkit-mask-image: linear-gradient(180deg, transparent 0, #000 56px, #000 calc(100% - 72px), transparent 100%); mask-image: linear-gradient(180deg, transparent 0, #000 56px, #000 calc(100% - 72px), transparent 100%); }
.pp-text::placeholder { color: var(--pp-faint); }
.pp-text::selection { background: rgba(42, 157, 143, 0.32); background: color-mix(in srgb, var(--pp-accent) 34%, transparent); }
.pp-text::-webkit-scrollbar { width: 10px; }
.pp-text::-webkit-scrollbar-track { background: transparent; }
.pp-text::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.07); border-radius: 5px; border: 3px solid transparent; background-clip: padding-box; }
.pp-text::-webkit-scrollbar-thumb:hover { background-color: rgba(255, 255, 255, 0.14); }

.pp-top, .pp-foot { position: absolute; left: 0; right: 0; display: flex; align-items: center; gap: 4px; padding: 0 16px; height: 48px; box-sizing: border-box;
  z-index: 2; opacity: 0; pointer-events: none; transition: opacity .45s ease; font: 500 12.5px/1 var(--main-font, "gg sans"), -apple-system, sans-serif; color: var(--pp-soft); }
.pp-top { top: 6px; }
.pp-foot { bottom: 8px; }
.pp-overlay.pp-chrome .pp-top, .pp-overlay.pp-chrome .pp-foot { opacity: 1; pointer-events: auto; transition-duration: .25s; }
.pp-pages { display: flex; align-items: center; gap: 2px; min-width: 0; flex: 1 1 auto; overflow: hidden; }
.pp-page { position: relative; display: flex; align-items: center; min-width: 0; max-width: 180px; border-radius: 14px; transition: background-color .15s ease; }
.pp-page:hover { background: rgba(255, 255, 255, 0.045); }
.pp-page-name { min-width: 0; height: 28px; padding: 0 12px; border: 0; background: none; color: var(--pp-soft); font: inherit; cursor: pointer;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; transition: color .15s ease; }
.pp-page-name:hover { color: var(--pp-ink); }
.pp-page.pp-current { background: rgba(255, 255, 255, 0.06); }
.pp-page.pp-current .pp-page-name { color: var(--pp-ink); }
.pp-page.pp-current::after { content: ""; position: absolute; left: 12px; right: 12px; bottom: 3px; height: 1.5px; border-radius: 1px; background: var(--pp-accent); opacity: .75; }
.pp-page .pp-icon-btn { width: 0; margin-right: 0; opacity: 0; overflow: hidden; transition: opacity .15s ease, width .15s ease, margin .15s ease; }
.pp-page:hover .pp-icon-btn, .pp-page .pp-icon-btn:focus-visible { width: 22px; margin-right: 4px; opacity: 1; }
.pp-page:hover .pp-page-name { padding-right: 4px; }

.pp-btn { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border: 0; border-radius: 9px; background: transparent;
  color: var(--pp-soft); font: inherit; cursor: pointer; white-space: nowrap; transition: background-color .15s ease, color .15s ease; }
.pp-btn:hover { background: rgba(255, 255, 255, 0.06); color: var(--pp-ink); }
.pp-btn:focus-visible, .pp-icon-btn:focus-visible, .pp-page-name:focus-visible { outline: 2px solid var(--pp-accent); outline-offset: -2px; }
.pp-btn.pp-new { padding: 0 10px 0 8px; color: var(--pp-faint); }
.pp-btn.pp-new:hover { color: var(--pp-ink); }
.pp-btn.pp-new .pp-icon { display: flex; width: 14px; height: 14px; }
.pp-btn.pp-new .pp-icon svg { width: 14px; height: 14px; }
.pp-btn.pp-primary { color: var(--pp-accent); background: rgba(42, 157, 143, 0.12); background: color-mix(in srgb, var(--pp-accent) 13%, transparent); }
.pp-btn.pp-primary:hover { color: #fff; background: rgba(42, 157, 143, 0.32); background: color-mix(in srgb, var(--pp-accent) 32%, transparent); }
.pp-kbd { font-size: 11.5px; opacity: .6; letter-spacing: .02em; }
.pp-icon-btn { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 8px;
  background: transparent; color: var(--pp-faint); cursor: pointer; transition: background-color .15s ease, color .15s ease; }
.pp-icon-btn:hover { background: rgba(255, 255, 255, 0.07); color: var(--pp-ink); }
.pp-icon-btn .pp-icon, .pp-icon-btn svg { display: flex; width: 14px; height: 14px; }
.pp-count { padding: 0 8px 0 10px; color: var(--pp-faint); font-variant-numeric: tabular-nums; white-space: nowrap; }
.pp-size { display: flex; align-items: center; gap: 0; }
.pp-size-label { color: var(--pp-faint); font-size: 12px; padding: 0 2px; }
.pp-gap { flex: 1 1 auto; }

.pp-note { position: absolute; z-index: 3; left: 50%; bottom: 66px; transform: translate(-50%, 6px); display: flex; align-items: center; gap: 10px; padding: 0 6px 0 14px; height: 34px;
  border-radius: 12px; background: rgba(40, 46, 51, 0.92); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.3), inset 0 0 0 1px rgba(255, 255, 255, 0.05);
  color: var(--pp-ink); font: 500 12.5px/1 var(--main-font, "gg sans"), -apple-system, sans-serif; opacity: 0; pointer-events: none;
  transition: opacity .25s ease, transform .25s ease; white-space: nowrap; }
.pp-note:not(:has(button)) { padding-right: 14px; }
.pp-note.pp-show { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
.pp-note .pp-note-act { height: 26px; padding: 0 10px; color: var(--pp-accent); }

@keyframes pp-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes pp-rise { from { opacity: 0; transform: translate(-50%, 10px) scale(.99); } to { opacity: 1; transform: translate(-50%, 0) scale(1); } }
@media (prefers-reduced-motion: reduce) {
  .pp-dim, .pp-sheet { animation: none; }
  .pp-button, .pp-top, .pp-foot, .pp-page, .pp-page-name, .pp-page .pp-icon-btn, .pp-btn, .pp-icon-btn, .pp-note { transition: none; }
}
`;
