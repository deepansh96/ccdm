// Headless checks for PromptPad (plain browser, a stand-in Discord with the other plugins' elements and key listeners).
// Usage: PW=<playwright-core> CHROME=<headless shell> SHOT_DIR=<dir> SHOT_PREFIX=<p> node pad/harness/run.js [--video]
const path = require("path"), fs = require("fs");
const {execFileSync} = require("child_process");
const {chromium} = require(process.env.PW || "playwright-core");
const PAD = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOT_DIR || path.join(PAD, "shots");
const PREFIX = process.env.SHOT_PREFIX || "";
const PAGE = "file://" + path.join(__dirname, "harness.html");
const SRC = fs.readFileSync(process.env.PAD_SRC || path.join(PAD, "PromptPad.plugin.js"), "utf8"); // PAD_SRC: run against another copy (e.g. the committed one)
const MOD = process.platform === "darwin" ? "Meta" : "Control";

const results = [];
const check = (name, ok, extra) => { results.push([ok ? "PASS" : "FAIL", name, ok ? "" : String(extra === undefined ? "" : extra).slice(0, 700)]); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let lastErrors = [];

async function open(browser, opts = {}) {
  const viewport = opts.viewport || {width: 1440, height: 900};
  const context = await browser.newContext({viewport, deviceScaleFactor: opts.scale || 1, reducedMotion: opts.reduced ? "reduce" : "no-preference"});
  await context.addInitScript(pp => { window.__PP = pp; }, {src: SRC, store: opts.store || {}, mode: opts.mode || "ok", cursor: !!opts.cursor, boot: opts.boot === undefined ? true : opts.boot});
  const pg = await context.newPage();
  const errors = [];
  pg.on("pageerror", e => errors.push(String(e)));
  pg.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await pg.goto(PAGE);
  await pg.waitForTimeout(150);
  lastErrors = errors;
  return {context, page: pg, errors};
}

const rect = (pg, sel) => pg.evaluate(s => { const n = document.querySelector(s); if (!n) return null; const r = n.getBoundingClientRect(); return {x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height)}; }, sel);
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const state = pg => pg.evaluate(() => {
  const p = window.plugin, t = document.querySelector(".pp-text"), o = document.querySelector(".pp-overlay");
  return {open: !!p.isOpen, shown: !!o && getComputedStyle(o).display !== "none", focused: document.activeElement === t, value: t ? t.value : null, start: t && t.selectionStart, end: t && t.selectionEnd,
    scroll: t ? Math.round(t.scrollTop) : 0, chrome: !!o && o.classList.contains("pp-chrome"), pages: p.data.pages.length, current: p.data.pages.findIndex(x => x.id === p.data.current),
    active: document.activeElement && (document.activeElement.id || document.activeElement.className), note: document.querySelector(".pp-note.pp-show") ? document.querySelector(".pp-note").innerText : ""};
});
const saved = pg => pg.evaluate(() => window.__store.PromptPad && window.__store.PromptPad.pad);
const rec = pg => pg.evaluate(() => JSON.parse(JSON.stringify(window.__rec)));
const resetRec = pg => pg.evaluate(() => { const r = window.__rec; r.winEarly = []; r.docCapture = []; r.docBubble = []; r.typeAnywhere = 0; r.paste = 0; r.dragDoc = 0; r.inserts = []; });
const restart = pg => pg.evaluate(() => { window.plugin.stop(); window.startPlugin(); });
const showChrome = async pg => { await pg.mouse.move(700, 450); await pg.mouse.move(720, 470, {steps: 3}); await pg.waitForTimeout(320); };

async function main() {
  const video = process.argv.includes("--video");
  fs.mkdirSync(SHOTS, {recursive: true});
  staticChecks();
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  try {
    if (video) await demo(browser);
    else for (const section of [button, editing, pages, output, isolation, comfort, fixes, fixesB, shots]) {
      try { await section(browser); } catch (e) { check(section.name + " ran to the end", false, String(e).split("\n")[0] + " | page errors: " + lastErrors.join("; ")); }
      for (const c of browser.contexts()) await c.close().catch(() => {});
    }
  } finally { await browser.close(); }
  for (const r of results) console.log(r.filter(Boolean).join("  "));
  const fails = results.filter(r => r[0] === "FAIL").length;
  console.log(results.length + " checks, " + (fails ? fails + " FAILED" : "all passed"));
  process.exitCode = fails ? 1 : 0;
}

function staticChecks() {
  check("metadata: PromptPad 1.0.1", /@name PromptPad\b/.test(SRC) && /@version 1\.0\.1\b/.test(SRC));
  check("no network, no require, no other plugin's code touched", !/\bfetch\(|XMLHttpRequest|BdApi\.Net|WebSocket|require\(/.test(SRC) && !/BdApi\.Plugins\.(disable|enable|reload)/.test(SRC));
  check("autosave debounce ≤ 400 ms", Number((SRC.match(/const SAVE_MS = (\d+)/) || [])[1]) <= 400);
}

// The title bar button: right of the sidebar toggle, past the circles when the sidebar is hidden, with or without ChannelPanes.
async function button(browser) {
  const {page: pg, errors} = await open(browser);
  const toggle = await rect(pg, ".cp-sidebar-toggle"), b = await rect(pg, ".pp-button");
  const hit = await pg.evaluate(r => { const n = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return n && n.closest(".pp-button") ? "button" : n && n.id; }, b);
  const style = await pg.evaluate(() => { const s = getComputedStyle(document.querySelector(".pp-button")); return {region: s.webkitAppRegion || s.getPropertyValue("-webkit-app-region"), title: document.querySelector(".pp-button").title}; });
  check("button just right of the sidebar toggle (x 176, y 5, 26×22), on top, no overlap, titled with the shortcut", b.x === 176 && b.y === 5 && b.width === 26 && b.height === 22 && !overlap(b, toggle) && hit === "button" && /Cmd\+Shift\+O|Ctrl\+Shift\+O/.test(style.title), JSON.stringify({b, toggle, hit, style}));
  // sidebar hidden: the circles move into the title bar (Health/Usage drawn at 75 % by ChannelPanes' sidebar CSS)
  await pg.evaluate(() => {
    document.documentElement.setAttribute("data-cv-nosidebar", "");
    [["dc-root dc-collapsed", 180, 24], ["hp-root hp-collapsed", 210, 18], ["up-root up-collapsed", 240, 18]].forEach(([c, x, s]) => { const d = document.createElement("div"); d.className = c + " fake-circle"; Object.assign(d.style, {left: x + "px", top: "4px", width: s + "px", height: s + "px"}); document.body.appendChild(d); });
  });
  await pg.waitForTimeout(60);
  const b2 = await rect(pg, ".pp-button");
  const circles = await pg.evaluate(() => [...document.querySelectorAll(".fake-circle")].map(n => { const r = n.getBoundingClientRect(); return {x: r.left, y: r.top, width: r.width, height: r.height}; }));
  check("sidebar hidden: moves past the three panels' title-bar slots at once (x 270) without overlapping any", b2.x === 270 && !circles.some(c => overlap(c, b2)) && !overlap(b2, toggle), JSON.stringify({b2, circles}));
  await pg.evaluate(() => { document.querySelectorAll(".fake-circle").forEach(n => n.remove()); document.documentElement.removeAttribute("data-cv-nosidebar"); });
  await pg.waitForTimeout(60);
  const b3 = await rect(pg, ".pp-button");
  await pg.evaluate(() => document.getElementById("cp-toggle").remove());
  await pg.waitForTimeout(1100);
  const b4 = await rect(pg, ".pp-button");
  check("sidebar shown again → back to x 176; without ChannelPanes (no toggle) it keeps x 176", b3.x === 176 && b4.x === 176, JSON.stringify({b3, b4}));
  await pg.locator(".pp-button").click();
  const s = await state(pg);
  check("button opens the pad: text focused, strips hidden until the mouse moves, placeholder 'Write your prompt…'", s.open && s.shown && s.focused && !s.chrome && (await pg.locator(".pp-text").getAttribute("placeholder")) === "Write your prompt…", JSON.stringify(s));
  const covered = await pg.evaluate(() => [[16, 16], [190, 57], [700, 57], [1000, 150], [176 + 13, 16]].map(([x, y]) => { const n = document.elementFromPoint(x, y); return n && n.closest(".pp-overlay") ? n.className : "UNCOVERED " + (n && (n.id || n.className)); }));
  check("open pad covers everything consistently (title bar, circles, pins row, popouts, its own button); the top strip stays a window drag area", covered.every(c => !/UNCOVERED/.test(c)) && covered[0] === "pp-drag", JSON.stringify(covered));
  await pg.locator(".pp-button").evaluate(n => n.click());
  check("the button toggles it closed again", !(await state(pg)).open);
  check("no page errors (button)", errors.length === 0, errors.join("; "));
}

// Typing, autosave, closing, reopening, restarts.
async function editing(browser) {
  let {page: pg, errors} = await open(browser);
  await pg.locator("#main-box").click();
  await pg.keyboard.press(MOD + "+Shift+KeyO");
  let s = await state(pg);
  check("Cmd+Shift+O opens it even with focus in Discord's message box", s.open && s.focused, JSON.stringify(s));
  await pg.keyboard.type("Refactor the auth module.\nKeep the public API stable.");
  await pg.waitForTimeout(150);
  const early = await saved(pg);
  await pg.waitForTimeout(300);
  const later = await saved(pg);
  check("autosave after a pause (≤ 400 ms), not on every key", (!early || !early.pages[0].text.includes("stable")) && later && later.pages[0].text === "Refactor the auth module.\nKeep the public API stable.", JSON.stringify({early, later}));
  await pg.evaluate(() => document.querySelector(".pp-text").setSelectionRange(9, 13));
  await pg.keyboard.press("Escape");
  s = await state(pg);
  check("Esc closes, text kept, focus back where it was (the message box)", !s.open && !s.shown && s.active === "main-box" && (await saved(pg)).pages[0].text.endsWith("stable."), JSON.stringify(s));
  await pg.keyboard.press(MOD + "+Shift+KeyO");
  s = await state(pg);
  check("reopen: same text, caret / selection where it was", s.open && s.focused && s.value.endsWith("stable.") && s.start === 9 && s.end === 13, JSON.stringify(s));
  // scroll position
  await pg.evaluate(() => { const t = document.querySelector(".pp-text"); t.setSelectionRange(t.value.length, t.value.length); });
  await pg.keyboard.press("Enter");
  await pg.evaluate(() => document.execCommand("insertText", false, Array.from({length: 80}, (_, i) => "Line " + (i + 1) + " of a long prompt with enough words to fill the column.").join("\n")));
  await pg.evaluate(() => { const t = document.querySelector(".pp-text"); t.setSelectionRange(400, 400); t.scrollTop = 900; });
  await pg.waitForTimeout(50);
  const scrollBefore = (await state(pg)).scroll;
  // clicking the dim area closes; a drag that starts in the text and ends on the dim does not
  const sheet = await rect(pg, ".pp-sheet");
  await pg.mouse.move(sheet.x + 200, sheet.y + 200); await pg.mouse.down(); await pg.mouse.move(40, 450, {steps: 4}); await pg.mouse.up();
  const stillOpen = (await state(pg)).open;
  await pg.evaluate(() => { const t = document.querySelector(".pp-text"); t.setSelectionRange(400, 400); t.scrollTop = 900; });
  await pg.mouse.click(40, 450);
  s = await state(pg);
  await pg.locator(".pp-button").click();
  const re = await state(pg);
  check("click on the dim area closes (a text drag that ends there does not); reopening restores caret and scroll", stillOpen && !s.open && re.open && re.start === 400 && Math.abs(re.scroll - scrollBefore) <= 2 && scrollBefore > 600, JSON.stringify({stillOpen, s: s.open, re: {start: re.start, scroll: re.scroll}, scrollBefore}));
  // stop while open with unsaved typing: flushed
  await pg.keyboard.type(" UNSAVED");
  await pg.evaluate(() => window.plugin.stop());
  const flushed = (await saved(pg)).pages[0].text.includes("UNSAVED");
  const gone = await pg.evaluate(() => document.querySelectorAll(".pp-button, .pp-overlay, #bd-style-PromptPad").length);
  await pg.keyboard.press(MOD + "+Shift+KeyO");
  const deadKey = await pg.evaluate(() => !document.querySelector(".pp-overlay"));
  check("stop() while open: unsaved text flushed; button, overlay, styles and the shortcut all gone", flushed && gone === 0 && deadKey, JSON.stringify({flushed, gone, deadKey}));
  await pg.evaluate(() => window.startPlugin());
  await pg.keyboard.press(MOD + "+Shift+KeyO");
  s = await state(pg);
  const kept = (await saved(pg)).pages[0];
  check("after a plugin restart: text, caret and scroll come back", s.open && s.value.includes("UNSAVED") && s.start === s.value.indexOf(" UNSAVED") + 8 && kept.scroll > 100 && Math.abs(s.scroll - kept.scroll) <= 2, JSON.stringify({start: s.start, scroll: s.scroll, kept: kept.scroll}));
  check("no page errors (editing)", errors.length === 0, errors.join("; "));
  // a Discord restart is a fresh page with the saved data
  const data = await saved(pg);
  ({page: pg, errors} = await open(browser, {store: {PromptPad: {pad: data}}}));
  await pg.keyboard.press(MOD + "+Shift+KeyO");
  s = await state(pg);
  check("after a Discord restart (fresh page, saved data): everything back", s.value === data.pages[0].text && s.start === data.pages[0].start && s.open, JSON.stringify({s: s.start, d: data.pages[0].start}));
  // bad saved data does not break it
  ({page: pg, errors} = await open(browser, {store: {PromptPad: {pad: {pages: [{id: 5, text: "x"}, {id: "a", text: 7}, null, {id: "b", text: "kept", start: -3, end: "x"}], current: "zz", size: 99}}}}));
  const clean = await pg.evaluate(() => window.plugin.data);
  check("odd saved data is cleaned (bad pages dropped, positions and size reset)", clean.pages.length === 1 && clean.pages[0].text === "kept" && clean.pages[0].start === 0 && clean.current === "b" && clean.size === 17 && errors.length === 0, JSON.stringify(clean));
}

// Pages: invisible for a single page; switcher, new, delete with undo, clear with undo.
async function pages(browser) {
  const {page: pg, errors} = await open(browser);
  await pg.locator(".pp-button").click();
  await pg.keyboard.type("Plan for the billing service");
  await showChrome(pg);
  const one = await pg.evaluate(() => ({pills: document.querySelectorAll(".pp-page").length, add: document.querySelector(".pp-new").innerText.trim(), chrome: getComputedStyle(document.querySelector(".pp-top")).opacity}));
  check("one page: no switcher, just a quiet 'New page' in the strip that fades in with the mouse", one.pills === 0 && one.add === "New page" && one.chrome === "1", JSON.stringify(one));
  await pg.locator(".pp-new").click();
  await pg.keyboard.type("\n\n  Second idea: \tlog cleanup  \nmore");
  await pg.waitForTimeout(50);
  let names = await pg.locator(".pp-page-name").allInnerTexts();
  let s = await state(pg);
  check("New page: switcher appears, pages titled by their first line", s.pages === 2 && s.current === 1 && same(names, ["Plan for the billing service", "Second idea: log cleanup"]), JSON.stringify({names, s}));
  await pg.locator(".pp-page-name").first().click();
  s = await state(pg);
  check("switching pages keeps each page's text and caret", s.current === 0 && s.value === "Plan for the billing service" && s.start === 28 && s.focused, JSON.stringify(s));
  await showChrome(pg);
  await pg.locator(".pp-page").nth(1).hover();
  await pg.locator(".pp-page").nth(1).locator("[data-act=delete-page]").click();
  s = await state(pg);
  check("delete a page (no confirm): gone at once, brief 'Page deleted · Undo'", s.pages === 1 && /Page deleted/.test(s.note) && /Undo/.test(s.note), JSON.stringify(s));
  await pg.locator(".pp-note [data-act=undo]").click();
  s = await state(pg);
  names = await pg.locator(".pp-page-name").allInnerTexts();
  check("Undo brings the page back in place", s.pages === 2 && names[1] === "Second idea: log cleanup" && !s.note, JSON.stringify({s, names}));
  await pg.locator(".pp-page-name").nth(1).click();
  await pg.locator(".pp-page").nth(1).hover();
  await pg.locator(".pp-page").nth(1).locator("[data-act=delete-page]").click();
  await pg.waitForTimeout(6300);
  s = await state(pg);
  check("without Undo the note leaves after ~6 s and the deletion stays (saved)", s.pages === 1 && !s.note && (await saved(pg)).pages.length === 1 && s.current === 0, JSON.stringify(s));
  await showChrome(pg);
  await pg.locator("[data-act=clear]").click();
  s = await state(pg);
  const clearedSaved = await pg.waitForTimeout(400).then(() => saved(pg));
  await pg.locator(".pp-note [data-act=undo]").click();
  const back = await state(pg);
  check("Clear page empties it with an Undo; Undo restores the text", s.value === "" && /Page cleared/.test(s.note) && clearedSaved.pages[0].text === "" && back.value === "Plan for the billing service", JSON.stringify({s, back}));
  await pg.locator("[data-act=clear]").click();
  await pg.keyboard.press(MOD + "+KeyZ");
  check("native Cmd+Z also undoes Clear page", (await state(pg)).value === "Plan for the billing service", (await state(pg)).value);
  check("no page errors (pages)", errors.length === 0, errors.join("; "));
}

// Copy and Send to message box.
async function output(browser) {
  let {page: pg, errors} = await open(browser);
  await pg.locator(".pp-button").click();
  const text = "Write tests for the parser.\n\n- cover empty input\n- cover unicode";
  await pg.evaluate(t => document.execCommand("insertText", false, t), text);
  await showChrome(pg);
  await pg.locator("[data-act=copy]").click();
  let s = await state(pg);
  await pg.evaluate(() => document.querySelector(".pp-text").setSelectionRange(0, 27));
  await pg.locator("[data-act=copy]").click();
  const s2 = await state(pg);
  await pg.keyboard.press(MOD + "+Shift+KeyC");
  const clip = await pg.evaluate(() => window.__clip.slice());
  check("Copy: whole page ('Copied'), the selection when there is one ('Selection copied'); Cmd+Shift+C copies all", same(clip, [text, "Write tests for the parser.", text]) && s.note === "Copied" && s2.note === "Selection copied" && s2.start === 0 && s2.end === 27, JSON.stringify({clip, n1: s.note, n2: s2.note}));
  await pg.evaluate(() => document.querySelector(".pp-text").setSelectionRange(5, 5));
  await pg.evaluate(() => { const b = document.getElementById("main-box"); b.innerHTML = "<div>Earlier draft: </div>"; });
  await pg.keyboard.press(MOD + "+Enter");
  await pg.waitForTimeout(350);
  s = await state(pg);
  const boxes = await pg.evaluate(() => ({main: document.getElementById("main-box").innerText, pane: document.getElementById("pane-box").innerText, focus: document.activeElement.id, inserts: window.__rec.inserts}));
  check("Cmd+Enter: pad closes, text lands in the MAIN chat's box (after what was there, all lines), the pane's box untouched, the box focused, nothing sent", !s.open && boxes.main.replace(/\n+/g, "\n") === "Earlier draft: Write tests for the parser.\n- cover empty input\n- cover unicode".replace(/\n+/g, "\n") &&
    boxes.pane === "" && boxes.focus === "main-box" && boxes.inserts.length === 1 && boxes.inserts[0].box === "main-box" && boxes.inserts[0].text === text, JSON.stringify(boxes));
  check("the page keeps its text after sending (Clear page is separate); no fallback toast", (await saved(pg)).pages[0].text === text && (await pg.evaluate(() => window.__toasts.length)) === 0);
  await pg.locator(".pp-button").click();
  await pg.evaluate(() => document.querySelector(".pp-text").setSelectionRange(29, 48));
  await showChrome(pg);
  await pg.locator("[data-act=send]").click();
  await pg.waitForTimeout(350);
  check("Send with a selection sends only the selection", (await pg.evaluate(() => window.__rec.inserts.slice(-1)[0].text)) === "- cover empty input");
  await pg.locator(".pp-button").click();
  await pg.evaluate(() => { const t = document.querySelector(".pp-text"); t.select(); document.execCommand("delete"); });
  await pg.keyboard.press(MOD + "+Enter");
  s = await state(pg);
  check("an empty page does not send (stays open, says so)", s.open && /Nothing to send/.test(s.note), JSON.stringify(s));
  check("no page errors (output)", errors.length === 0, errors.join("; "));
  // fallbacks: the box does not listen, or ignores the text
  for (const mode of ["nolistener", "ignore"]) {
    ({page: pg, errors} = await open(browser, {mode, store: {PromptPad: {pad: {pages: [{id: "a", text: "Fallback text"}], current: "a"}}}}));
    await pg.locator(".pp-button").click();
    await pg.keyboard.press(MOD + "+Enter");
    await pg.waitForTimeout(400);
    const f = await pg.evaluate(() => ({toasts: window.__toasts.slice(), clip: window.__clip.slice(), open: window.plugin.isOpen}));
    check("send fallback (" + mode + "): clipboard + a toast saying so", !f.open && same(f.clip, ["Fallback text"]) && f.toasts.length === 1 && /clipboard/.test(f.toasts[0]), JSON.stringify(f));
  }
}

// Keys and focus never leak to Discord or other plugins while the pad is open.
async function isolation(browser) {
  const {page: pg, errors} = await open(browser);
  await pg.locator(".pp-button").click();
  await resetRec(pg);
  await pg.keyboard.type("abc");
  for (const k of [MOD + "+KeyK", MOD + "+Slash", "Alt+ArrowUp", "PageUp", MOD + "+KeyF"]) await pg.keyboard.press(k);
  await pg.evaluate(() => document.querySelector(".pp-text").setSelectionRange(3, 3));
  for (const k of ["ArrowLeft", "Backspace"]) await pg.keyboard.press(k);
  let r = await rec(pg);
  let s = await state(pg);
  check("typing and shortcuts while open: nothing reaches document listeners (Discord shortcuts, type-anywhere, PinnedChannels)", r.docCapture.length === 0 && r.docBubble.length === 0 && r.typeAnywhere === 0 && s.value === "ac" && s.focused, JSON.stringify({r, v: s.value}));
  check("known limit: a window listener registered before PromptPad (ChannelPanes' Cmd+\\ sidebar key) still sees keys", r.winEarly.length > 0);
  await pg.evaluate(() => document.getElementById("main-box").focus());
  await pg.waitForTimeout(80);
  s = await state(pg);
  check("Discord stealing focus back (box.focus()) is undone: focus returns to the pad", s.focused && s.open, JSON.stringify(s));
  await resetRec(pg);
  await pg.evaluate(() => { const t = document.querySelector(".pp-text"); const dt = new DataTransfer(); dt.setData("text/plain", "pasted"); t.dispatchEvent(new ClipboardEvent("paste", {bubbles: true, cancelable: true, clipboardData: dt})); });
  const drag = await pg.evaluate(() => { const dt = new DataTransfer(); dt.items.add(new File(["x"], "a.png", {type: "image/png"})); const ev = new DragEvent("dragover", {bubbles: true, cancelable: true, dataTransfer: dt}); document.querySelector(".pp-sheet").dispatchEvent(ev); return ev.defaultPrevented; });
  r = await rec(pg);
  check("paste stays in the pad (Discord's global paste does not see it); dragged files are refused, never reach Discord's upload overlay", r.paste === 0 && r.dragDoc === 0 && drag, JSON.stringify({r, drag}));
  await pg.keyboard.press("Escape");
  await resetRec(pg);
  await pg.locator("#main-box").click();
  await pg.keyboard.type("hi");
  r = await rec(pg);
  check("closed: Discord gets its keys again (nothing left hooked)", r.docBubble.length === 2 && (await pg.evaluate(() => document.getElementById("main-box").innerText)) === "hi", JSON.stringify(r));
  const z = await pg.evaluate(() => { const o = document.querySelector(".pp-overlay"); return Number(getComputedStyle(o).zIndex); });
  check("overlay sits above the panels (2147483000), title bar (999999), pins row and popouts", z > 2147483000, z);
  check("no page errors (isolation)", errors.length === 0, errors.join("; "));
}

// Small comforts: count, text size, Tab, plain text, spellcheck, wrapping, reduced motion.
async function comfort(browser) {
  let {page: pg, errors} = await open(browser);
  await pg.locator(".pp-button").click();
  await pg.keyboard.type("Three small words");
  await showChrome(pg);
  check("quiet count in the strip: '3 words · 17 characters'", (await pg.locator(".pp-count").innerText()) === "3 words · 17 characters", await pg.locator(".pp-count").innerText());
  const f0 = await pg.evaluate(() => getComputedStyle(document.querySelector(".pp-text")).fontSize);
  await pg.locator("[data-act=size-up]").click(); await pg.locator("[data-act=size-up]").click();
  const f1 = await pg.evaluate(() => getComputedStyle(document.querySelector(".pp-text")).fontSize);
  await pg.locator("[data-act=size-down]").click();
  const f2 = await pg.evaluate(() => getComputedStyle(document.querySelector(".pp-text")).fontSize);
  await restart(pg);
  const f3 = await pg.evaluate(() => getComputedStyle(document.querySelector(".pp-text")).fontSize);
  const lh = await pg.evaluate(() => { const s = getComputedStyle(document.querySelector(".pp-text")); return parseFloat(s.lineHeight) / parseFloat(s.fontSize); });
  check("text size 17 px by default (line height ~1.7); − / + step it, saved across restarts", f0 === "17px" && f1 === "19px" && f2 === "18px" && f3 === "18px" && lh > 1.55 && lh < 1.75 && (await saved(pg)).size === 18, JSON.stringify({f0, f1, f2, f3, lh}));
  await pg.locator(".pp-button").click();
  await pg.evaluate(() => { const t = document.querySelector(".pp-text"); t.setSelectionRange(0, 0); });
  await pg.keyboard.press("Tab");
  let v = (await state(pg)).value;
  await pg.keyboard.press(MOD + "+KeyZ");
  const undone = (await state(pg)).value;
  await pg.evaluate(() => { const t = document.querySelector(".pp-text"); t.value = "a\nb\nc"; t.dispatchEvent(new Event("input")); t.setSelectionRange(0, 5); });
  await pg.keyboard.press("Tab");
  const ind = (await state(pg)).value;
  await pg.keyboard.press("Shift+Tab");
  const out = await state(pg);
  check("Tab inserts 4 spaces (undoable); with lines selected Tab / Shift+Tab indent / outdent them", v === "    Three small words" && undone === "Three small words" && ind === "    a\n    b\n    c" && out.value === "a\nb\nc" && out.start === 0 && out.end === 5, JSON.stringify({v, undone, ind, out: out.value}));
  const props = await pg.evaluate(() => { const t = document.querySelector(".pp-text"); t.value = "x".repeat(400) + " " + "word ".repeat(200); return {tag: t.tagName, spell: t.spellcheck, wrap: t.scrollWidth <= t.clientWidth, ws: getComputedStyle(t).whiteSpace}; });
  check("plain text only (a textarea), spellcheck on, soft-wrap (no sideways scroll even for a long word)", props.tag === "TEXTAREA" && props.spell && props.wrap && props.ws === "pre-wrap", JSON.stringify(props));
  await pg.waitForTimeout(450);
  const look = await pg.evaluate(() => { const t = getComputedStyle(document.querySelector(".pp-text")), s = document.querySelector(".pp-sheet").getBoundingClientRect(); return {caret: t.caretColor, w: Math.round(s.width), h: Math.round(s.height), textW: Math.round(document.querySelector(".pp-text").clientWidth - parseFloat(t.paddingLeft) - parseFloat(t.paddingRight))}; });
  check("look: accent caret (theme --main-color), a ~760 px sheet with a ~600 px text column, tall", look.caret === "rgb(42, 157, 143)" && look.w === 760 && look.textW <= 610 && look.textW >= 580 && look.h > 750, JSON.stringify(look));
  check("no page errors (comfort)", errors.length === 0, errors.join("; "));
  ({page: pg, errors} = await open(browser, {reduced: true}));
  await pg.locator(".pp-button").click();
  const rm = await pg.evaluate(() => ({sheet: getComputedStyle(document.querySelector(".pp-sheet")).animationName, dim: getComputedStyle(document.querySelector(".pp-dim")).animationName, strip: getComputedStyle(document.querySelector(".pp-top")).transitionDuration}));
  check("reduced motion: no open animation, strips switch without fading", rm.sheet === "none" && rm.dim === "none" && rm.strip === "0s", JSON.stringify(rm));
}

// Regressions from the bug review (#4, #6, #10, #11, #12, #18, S2) and the idle-cost change.
async function fixes(browser) {
  let {page: pg, errors} = await open(browser);
  const titleBar = () => pg.evaluate(() => {
    document.documentElement.setAttribute("data-cv-nosidebar", "");
    [["dc-root dc-collapsed", 180], ["hp-root hp-collapsed", 210], ["up-root up-collapsed", 240]].forEach(([c, x]) => { const d = document.createElement("div"); d.className = c + " fake-circle"; Object.assign(d.style, {left: x + "px", top: "4px", width: "24px", height: "24px"}); document.body.appendChild(d); });
  });
  await titleBar();
  await pg.waitForTimeout(60);
  const placed = (await rect(pg, ".pp-button")).x;
  await pg.evaluate(() => { window.plugin.stop(); window.plugin.start(); });
  await pg.waitForTimeout(60);
  const restarted = (await rect(pg, ".pp-button")).x;
  check("#4 disable + enable with the sidebar hidden: the button goes back past the circles (not under Controls at x 176)", placed === 270 && restarted === 270, JSON.stringify({placed, restarted}));
  // #10: Controls expanded (its circle leaves the title bar), then collapsed again: the button never moves into its slot
  const moves = await pg.evaluate(async () => {
    const dc = document.querySelector(".dc-root"), xs = [];
    const at = () => Math.round(document.querySelector(".pp-button").getBoundingClientRect().left);
    dc.classList.remove("dc-collapsed"); Object.assign(dc.style, {left: "700px", top: "80px", width: "260px", height: "300px"});
    window.plugin.place(); xs.push(at());
    dc.classList.add("dc-collapsed"); Object.assign(dc.style, {left: "180px", top: "4px", width: "24px", height: "24px"});
    window.plugin.place(); xs.push(at());
    return xs;
  });
  check("#10 expanding / collapsing a panel in title-bar mode never moves the button into the empty slot", JSON.stringify(moves) === "[270,270]", JSON.stringify(moves));
  // body childList observer: a panel appearing moves the button within a frame (no 1 s poll any more)
  const quick = await pg.evaluate(async () => {
    document.querySelectorAll(".fake-circle").forEach(n => n.remove());
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const none = Math.round(document.querySelector(".pp-button").getBoundingClientRect().left);
    const d = document.createElement("div"); d.className = "dc-root dc-collapsed fake-circle"; Object.assign(d.style, {left: "180px", top: "4px", width: "24px", height: "24px"}); document.body.appendChild(d);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {none, one: Math.round(document.querySelector(".pp-button").getBoundingClientRect().left), timerMs: 5000};
  });
  check("hygiene: the spot follows panels coming and going at once (observers), the poll is down from 1 s to 5 s and skips hidden windows", quick.none === 176 && quick.one === 210 && /PLACE_MS = 5000/.test(SRC) && /if \(!document\.hidden\) this\.place\(\)/.test(SRC), JSON.stringify(quick));
  await pg.evaluate(() => { document.querySelectorAll(".fake-circle").forEach(n => n.remove()); document.documentElement.removeAttribute("data-cv-nosidebar"); });
  // #12
  const twice = await pg.evaluate(() => { window.plugin.start(); const running = [document.querySelectorAll(".pp-button").length, document.querySelectorAll(".pp-overlay").length, document.querySelectorAll("#bd-style-PromptPad").length];
    window.plugin.stop(); return {running, left: document.querySelectorAll(".pp-button, .pp-overlay, #bd-style-PromptPad").length}; });
  await pg.keyboard.press(MOD + "+Shift+KeyO");
  const dead = await pg.evaluate(() => !document.querySelector(".pp-overlay"));
  check("#12 start() twice then stop(): one button / overlay / style while running, nothing left after (shortcut gone too)", JSON.stringify(twice.running) === "[1,1,1]" && twice.left === 0 && dead, JSON.stringify(twice));
  check("no page errors (fixes A)", errors.length === 0, errors.join("; "));
}

async function fixesB(browser) {
  let {page: pg, errors} = await open(browser);
  // #6: a window listener added after the pad opened (e.g. a plugin reloaded meanwhile) sees nothing
  await pg.locator(".pp-button").click();
  const late = await pg.evaluate(() => { window.__late = 0; window.__lateFn = () => window.__late++; window.addEventListener("keydown", window.__lateFn, true); return true; });
  await pg.keyboard.type("xy");
  const lateCount = await pg.evaluate(() => { window.removeEventListener("keydown", window.__lateFn, true); return window.__late; });
  check("#6 keys stop at PromptPad with stopImmediatePropagation (window listeners added after it see nothing)", late && lateCount === 0, lateCount);
  // #18
  const ind = await pg.evaluate(() => { const t = document.querySelector(".pp-text"); t.value = "\nfoo\nbar"; t.dispatchEvent(new Event("input")); t.setSelectionRange(0, t.value.length); return true; });
  await pg.keyboard.press("Tab");
  const after18 = await pg.evaluate(() => { const t = document.querySelector(".pp-text"); return {v: t.value, s: t.selectionStart, e: t.selectionEnd}; });
  check("#18 Tab on lines selected from the very start (text opening with a blank line) includes the first line", ind && after18.v === "    \n    foo\n    bar" && after18.s === 0 && after18.e === after18.v.length, JSON.stringify(after18));
  // #11: at the 12-page limit, delete → new page → the old Undo is gone (cannot restore a 13th page)
  const pages = await pg.evaluate(() => {
    const p = window.plugin;
    for (let i = p.data.pages.length; i < 12; i++) p.newPage();
    p.deletePage(p.data.pages[0].id);
    const undoShown = !!document.querySelector(".pp-note.pp-show [data-act=undo]");
    p.newPage();
    const undoAfterNew = !!document.querySelector(".pp-note.pp-show [data-act=undo]");
    p.undoLast();
    const count = p.data.pages.length;
    p.undo = {kind: "page", page: {id: "zz", text: "x", start: 0, end: 0, scroll: 0}, index: 0, current: true}; // a stale undo forced in
    p.undoLast();
    return {undoShown, undoAfterNew, count, forced: p.data.pages.length, note: document.querySelector(".pp-note").innerText};
  });
  check("#11 at 12 pages: New page drops the pending Undo; Undo never goes past 12 pages", pages.undoShown && !pages.undoAfterNew && pages.count === 12 && pages.forced === 12 && /Up to 12 pages/.test(pages.note), JSON.stringify(pages));
  check("no page errors (fixes B)", errors.length === 0, errors.join("; "));
  // S2: the send check must not cry wolf
  for (const [mode, text, extra] of [["slate", "A prompt sent quickly", "enter"], ["replace", "Short", ""], ["emoji", ":smile: thanks for the review", ""]]) {
    ({page: pg, errors} = await open(browser, {mode, store: {PromptPad: {pad: {pages: [{id: "a", text}], current: "a"}}}}));
    await pg.locator(".pp-button").click();
    await pg.keyboard.press(MOD + "+Enter");
    if (extra === "enter") await pg.waitForTimeout(100).then(() => pg.evaluate(() => { const b = document.getElementById("main-box"); b.__editor.children = [{type: "line", children: [{text: ""}]}]; b.innerHTML = ""; })); // the user pressed Enter at 100 ms
    await pg.waitForTimeout(400);
    const f = await pg.evaluate(() => ({toasts: window.__toasts.slice(), clip: window.__clip.slice(), inserts: window.__rec.inserts.length}));
    check("S2 send check (" + (mode === "slate" ? "sent with Enter within 250 ms" : mode === "replace" ? "replaced a longer selection" : "text starting with an emoji") + "): no false 'could not fill' toast, clipboard untouched", f.inserts === 1 && f.toasts.length === 0 && f.clip.length === 0 && errors.length === 0, JSON.stringify(f));
    await pg.context().close();
  }
}

// 2× screenshots for the owner.
async function shots(browser) {
  const {page: pg} = await open(browser, {scale: 2});
  const b = await rect(pg, ".pp-button");
  await pg.screenshot({path: path.join(SHOTS, PREFIX + "titlebar.png"), clip: {x: 0, y: 0, width: 420, height: 80}});
  await pg.locator(".pp-button").click();
  await pg.mouse.move(1430, 890);
  await pg.waitForTimeout(2900); // the strips fade out after the mouse rests
  await pg.screenshot({path: path.join(SHOTS, PREFIX + "empty.png")});
  await pg.evaluate(() => document.execCommand("insertText", false, "Refactor the session handling in the API gateway.\n\nContext: requests sometimes reuse a stale token after a refresh, which shows up as random 401s in the mobile app. Logs are in #agent-runs from this morning.\n\nWhat I want:\n- find where the token cache is read and written\n- make refresh atomic, so two requests can never race\n- add a test that reproduces the race before the fix\n\nKeep the public API unchanged, and tell me before touching the database layer."));
  await pg.waitForTimeout(400);
  await pg.screenshot({path: path.join(SHOTS, PREFIX + "writing.png")});
  await pg.locator(".pp-new").evaluate(n => n.click());
  await pg.evaluate(() => document.execCommand("insertText", false, "Review the migration plan for the billing tables"));
  await showChrome(pg);
  await pg.locator(".pp-page-name").first().click();
  await pg.locator(".pp-page").nth(1).hover();
  await pg.waitForTimeout(300);
  await pg.screenshot({path: path.join(SHOTS, PREFIX + "strips.png")});
  await pg.locator("[data-act=copy]").click();
  await pg.waitForTimeout(300);
  await pg.screenshot({path: path.join(SHOTS, PREFIX + "copied.png")}); // full page: clipped captures drop the sheet's backdrop blur
  results.push(["PASS", "screenshots (2×) saved: titlebar, empty, writing, strips, copied", ""]);
  void b;
}

async function demo(browser) {
  const dir = path.join(SHOTS, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const viewport = {width: 1280, height: 760};
  const {context, page: pg} = await open(browser, {cursor: true, viewport});
  const frames = [];
  const cdp = await context.newCDPSession(pg);
  cdp.on("Page.screencastFrame", f => {
    const file = "f" + String(frames.length + 1).padStart(5, "0") + ".jpg";
    fs.writeFileSync(path.join(dir, file), Buffer.from(f.data, "base64"));
    frames.push({file, ts: f.metadata.timestamp});
    cdp.send("Page.screencastFrameAck", {sessionId: f.sessionId}).catch(() => {});
  });
  await cdp.send("Page.startScreencast", {format: "jpeg", quality: 82, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1});
  const cap = t => pg.evaluate(t => window.setCaption(t), t);
  const pause = ms => pg.waitForTimeout(ms);
  const to = async (sel, steps = 14) => { const b = await pg.locator(sel).first().boundingBox(); await pg.mouse.move(b.x + b.width / 2, b.y + b.height / 2, {steps}); };
  const click = async sel => { await to(sel); await pause(160); await pg.mouse.down(); await pause(60); await pg.mouse.up(); };
  await pg.mouse.move(640, 400);
  await cap("The pencil in the title bar opens the prompt pad"); await pause(900); await click(".pp-button"); await pause(900);
  await cap("Just the text while you write"); await pg.mouse.move(1270, 750, {steps: 6}); await pause(300);
  await pg.keyboard.type("Refactor the session handling in the API gateway.\n\nRequests sometimes reuse a stale token after a refresh.\n- make refresh atomic\n- add a test for the race", {delay: 28}); await pause(900);
  await cap("Move the mouse: quiet strips fade in"); await pg.mouse.move(900, 500, {steps: 10}); await pause(1400);
  await cap("A second page for another prompt"); await click(".pp-new"); await pause(400);
  await pg.keyboard.type("Review the billing migration plan", {delay: 30}); await pause(700);
  await pg.mouse.move(700, 300, {steps: 6}); await pause(500); await click(".pp-page-name"); await pause(1000);
  await cap("Copy: the page, or the selection"); await click("[data-act=copy]"); await pause(1400);
  await cap("Esc closes; the text stays"); await pg.keyboard.press("Escape"); await pause(1200);
  await cap("Reopen (Cmd+Shift+O): text and caret are where you left them"); await pg.keyboard.press(MOD + "+Shift+KeyO"); await pause(1600);
  await cap("Send to message box (Cmd+Enter): fills the channel's box, you press Enter"); await pg.mouse.move(900, 520, {steps: 8}); await pause(400); await click("[data-act=send]"); await pause(2200);
  await cap(""); await pause(300);
  await cdp.send("Page.stopScreencast");
  await context.close();
  const lines = [];
  frames.forEach((f, i) => { lines.push("file '" + f.file + "'", "duration " + Math.max(0.01, (frames[i + 1] || {ts: f.ts + 0.3}).ts - f.ts).toFixed(3)); });
  lines.push("file '" + frames[frames.length - 1].file + "'");
  fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
  const outFile = path.join(SHOTS, PREFIX + "demo.mp4");
  execFileSync(process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-movflags", "+faststart", outFile], {cwd: dir, stdio: "inherit"});
  fs.rmSync(dir, {recursive: true, force: true});
  results.push(["PASS", "video saved (" + Math.round(fs.statSync(outFile).size / 1024) + " KB)", outFile]);
}

main().catch(e => { console.error(e); process.exitCode = 1; });
