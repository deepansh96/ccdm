// Headless test run for PinnedChannels against a fake Discord page. Usage (from anywhere):
//   PW=<path to playwright-core> CHROME=<headless shell binary> [SHOT_DIR=<dir>] [SHOT_PREFIX=x] node pins/harness/run.js [--video]
// One browser launch per run, closed at the end. Screenshots go to SHOT_DIR (default pins/shots/); with --video one
// short demo (SHOT_DIR/<prefix>-demo.mp4) recorded with the DevTools screencast and encoded by the system ffmpeg
// (FFMPEG=..., default /opt/homebrew/bin/ffmpeg), as health/harness does (Playwright's recordVideo needs its own ffmpeg build).
const path = require("path"), fs = require("fs");
const {chromium} = require(process.env.PW || "playwright-core");
const PINS = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOT_DIR || path.join(PINS, "shots");
const PREFIX = process.env.SHOT_PREFIX || "pins";
const PAGE = "file://" + path.join(__dirname, "harness.html");
const PLUGIN_SRC = fs.readFileSync(path.join(PINS, "PinnedChannels.plugin.js"), "utf8");
fs.mkdirSync(SHOTS, {recursive: true});

const results = [];
const check = (name, ok, extra) => { results.push([ok ? "PASS" : "FAIL", name, ok ? "" : String(extra === undefined ? "" : typeof extra === "string" ? extra : JSON.stringify(extra)).slice(0, 500)]); };
const SIZE = 26, GAP = 6, EDGE = 12;

async function open(browser, opts = {}) {
  const viewport = opts.viewport || {width: 1600, height: 900};
  const contextOpts = {viewport, deviceScaleFactor: opts.video ? 1 : 2, reducedMotion: opts.reducedMotion || "no-preference"};
  const context = await browser.newContext(contextOpts);
  await context.addInitScript(pc => { window.__PC = pc; }, {state: opts.state || null, selected: opts.selected || "201", loaded: opts.loaded !== false, cursor: !!opts.video, src: opts.src || null, theme: opts.theme || null, lateUsers: opts.lateUsers || null});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(PAGE);
  await page.waitForFunction(() => window.plugin && document.querySelector(".pc-root"));
  return {context, page, errors};
}

// Geometry of everything that matters, measured independently of the plugin's own code.
const settled = page => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === "running" && a.effect && a.effect.target && a.effect.target.closest && a.effect.target.closest(".pc-row")), null, {timeout: 1500}).catch(() => {});
const geom = async page => { await settled(page); return geomNow(page); };
const geomNow = page => page.evaluate(() => {
  const R = n => { if (!n) return null; const r = n.getBoundingClientRect(); return {x: r.left, y: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom}; };
  const row = document.querySelector(".pc-row");
  const on = !!row && row.classList.contains("pc-on") && getComputedStyle(row).visibility === "visible";
  const header = document.querySelector('#chat section[class*="title_"]');
  const title = header && header.querySelector('[class*="children_"]');
  let titleRight = null;
  if (title) for (const k of title.children) { if (/hiddenVisually_/.test(k.className)) continue; const r = k.getBoundingClientRect(); if (r.width > 1) titleRight = Math.max(titleRight || 0, r.right); }
  const toolbar = header && header.querySelector('[class*="toolbar_"]');
  const tools = toolbar ? Array.from(toolbar.children).map(R) : [];
  const bubbles = Array.from(document.querySelectorAll(".pc-row .pc-bubble[data-pc-id]")).filter(b => getComputedStyle(b).display !== "none")
    .map(b => Object.assign(R(b), {id: b.getAttribute("data-pc-id"), gid: (window.plugin.byId(b.getAttribute("data-pc-id")) || {}).group || null, cls: b.className, text: b.textContent, img: !!b.querySelector("img"), label: b.getAttribute("aria-label")}));
  const chips = Array.from(document.querySelectorAll(".pc-row .pc-chip")).filter(c => getComputedStyle(c).display !== "none")
    .map(c => Object.assign(R(c), {gid: c.getAttribute("data-pc-group"), cls: c.className, name: c.querySelector(".pc-chip-name").textContent, count: c.querySelector(".pc-chip-count").textContent,
      countShown: getComputedStyle(c.querySelector(".pc-chip-count")).display !== "none", mark: (c.querySelector(".pc-mark") || {}).className || "", markText: (c.querySelector(".pc-mark") || {}).textContent || ""}));
  const caps = Array.from(document.querySelectorAll(".pc-row .pc-cap")).filter(c => getComputedStyle(c).display !== "none")
    .map(c => Object.assign(R(c), {gid: c.getAttribute("data-pc-group"), cls: c.className}));
  const seq = Array.from(document.querySelectorAll(".pc-row > :not(.pc-caps)")).filter(n => getComputedStyle(n).display !== "none")
    .map(n => n.classList.contains("pc-chip") ? "g:" + n.querySelector(".pc-chip-name").textContent : n.classList.contains("pc-more") ? "+" : n.getAttribute("data-pc-id")).join(" ");
  const more = document.querySelector(".pc-more");
  const moreOn = !!more && getComputedStyle(more).display !== "none";
  const clipped = Array.from(document.querySelectorAll(".pc-row .pc-mark")).some(m => { for (let n = m.parentElement; n && !n.classList.contains("pc-root"); n = n.parentElement) if (getComputedStyle(n).overflow !== "visible") return true; return false; });
  const topmost = bubbles.every(b => { const hit = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2); return !!hit && !!hit.closest('.pc-bubble[data-pc-id="' + b.id + '"]'); });
  return {on, clipped, chips, caps, toolbarBox: toolbar ? R(toolbar) : null, seq, groups: ((window.__store.PinnedChannels || {}).state || {}).groups || null, row: on ? R(row) : null, header: R(header), toolbarCy: toolbar ? R(toolbar).y + R(toolbar).h / 2 : null, topmost, titleRight, toolbarLeft: tools.length ? Math.min(...tools.map(t => t.x)) : null, tools,
    bubbles, more: moreOn ? Object.assign(R(more), {text: (more.querySelector(".pc-face") || {}).textContent, cls: more.className}) : null,
    order: window.plugin.pins.map(p => p.id), saved: ((window.__store.PinnedChannels || {}).state || {}).pins || null};
});
const overlaps = (a, b) => !!(a && b && a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5);
// The row sits inside the header, vertically centred, clear of the title and of every toolbar button.
function placementOk(g) {
  if (!g.on || !g.row || !g.header) return false;
  const all = g.bubbles.concat(g.chips || [], g.caps || [], g.more ? [g.more] : []);
  const cy = g.toolbarCy; // centred on the toolbar icons (the live section is 49 tall, its icon row 32)
  return all.every(b => Math.abs(b.y + b.h / 2 - cy) <= 1 && b.x >= g.header.x && b.r <= g.header.r && b.x >= g.titleRight + EDGE - 1 && b.r <= g.toolbarLeft - EDGE + 1
    && !g.tools.some(t => overlaps(b, t)));
}
// Capsules: each encloses exactly its group's visible members (label + pins), sits in the toolbar band inside the header,
// no capsule overlaps another or a non-member, spacing inside 2 px and between sections 10 px, marks never clipped.
function capsOk(g) {
  const bad = [];
  const items = g.bubbles.concat(g.chips || [], g.more ? [Object.assign({more: true}, g.more)] : []);
  const visibleGroups = new Set((g.chips || []).map(c => c.gid));
  if ((g.caps || []).length !== visibleGroups.size) bad.push("caps " + (g.caps || []).length + " vs groups shown " + visibleGroups.size);
  for (const cap of g.caps || []) {
    const members = items.filter(it => !it.more && it.gid === cap.gid);
    const others = items.filter(it => it.more || it.gid !== cap.gid);
    if (!members.length) { bad.push(cap.gid + ": empty capsule"); continue; }
    const lo = Math.min(...members.map(m => m.x)), hi = Math.max(...members.map(m => m.r));
    if (!(cap.x <= lo - 1 && cap.r >= hi + 1.5 && cap.r <= hi + 8)) bad.push(cap.gid + ": does not hug its members " + JSON.stringify({cap: [cap.x, cap.r], lo, hi}));
    if (members.some(m => m.y < cap.y - 0.5 || m.b > cap.b + 0.5)) bad.push(cap.gid + ": member outside vertically");
    if (others.some(o => o.x < cap.r - 0.5 && o.r > cap.x + 0.5)) bad.push(cap.gid + ": overlaps a non-member");
    if (g.toolbarBox && (cap.y < g.toolbarBox.y - 0.5 || cap.b > g.toolbarBox.b + 0.5)) bad.push(cap.gid + ": outside the 32 px toolbar band");
    if (g.header && (cap.y <= g.header.y || cap.b >= g.header.b)) bad.push(cap.gid + ": touches the header edge");
    const pins = members.filter(m => m.id).sort((a, b) => a.x - b.x);
    for (let i = 1; i < pins.length; i++) if (Math.abs(pins[i].x - pins[i - 1].r - 2) > 0.6) bad.push(cap.gid + ": inner gap " + (pins[i].x - pins[i - 1].r));
  }
  const caps = (g.caps || []).slice().sort((a, b) => a.x - b.x);
  for (let i = 1; i < caps.length; i++) if (caps[i].x - caps[i - 1].r < 10 - 0.6) bad.push("capsules too close " + (caps[i].x - caps[i - 1].r));
  const loose = g.bubbles.filter(b => !b.gid).sort((a, b) => a.x - b.x);
  if (loose.length && caps.length && Math.abs(caps[0].x - loose[loose.length - 1].r - 10) > 0.6) bad.push("ungrouped → first capsule " + (caps[0].x - loose[loose.length - 1].r));
  if (g.clipped) bad.push("a mark has a clipping ancestor");
  return bad;
}
const rightAligned = g => g.row && Math.abs(g.row.r - (g.toolbarLeft - EDGE)) <= 1;
const ids = g => g.bubbles.map(b => b.id).join(",");
const center = b => ({x: b.x + b.w / 2, y: b.y + b.h / 2});
const pinVia = (page, navId, props) => page.evaluate(([n, p]) => window.menuAction(n, p), [navId, props]);
const settle = (page, ms = 120) => page.waitForTimeout(ms);
// The card shows ~280 ms after hovering (then a 120 ms fade): wait for it unless checking that it is hidden.
const cardInfo = async (page, expectVisible = true) => {
  if (expectVisible) { await page.waitForFunction(() => getComputedStyle(document.querySelector(".pc-card")).visibility === "visible", null, {timeout: 1500}).catch(() => {}); await page.waitForTimeout(150); }
  return cardNow(page);
};
const cardNow = page => page.evaluate(() => {
  const c = document.querySelector(".pc-card");
  const r = c.getBoundingClientRect();
  return {visible: getComputedStyle(c).visibility === "visible", text: c.innerText, x: r.left, y: r.top, r: r.right, b: r.bottom};
});

async function shot(page, name, pad = 30) {
  await page.waitForTimeout(220);
  const box = await page.evaluate(() => {
    const parts = [document.querySelector('#chat section[class*="title_"]'), document.querySelector(".pc-card.pc-on"), document.querySelector(".pc-list.pc-on"), document.querySelector(".mock-menu")].filter(Boolean);
    const rs = parts.map(n => n.getBoundingClientRect());
    if (!rs.length) return null;
    return {x0: Math.min(...rs.map(r => r.left)), y0: Math.min(...rs.map(r => r.top)), x1: Math.max(...rs.map(r => r.right)), y1: Math.max(...rs.map(r => r.bottom))};
  });
  const vp = page.viewportSize();
  const clip = box ? {x: Math.max(0, box.x0 - pad), y: Math.max(0, box.y0 - pad)} : {x: 0, y: 0};
  if (box) { clip.width = Math.min(vp.width, box.x1 + pad) - clip.x; clip.height = Math.min(vp.height, box.y1 + pad) - clip.y; } else { clip.width = vp.width; clip.height = 120; }
  await page.screenshot({path: path.join(SHOTS, PREFIX + "-" + name + ".png"), clip});
}

function staticChecks() {
  const code = PLUGIN_SRC.replace(/const CSS = `[\s\S]*?`;/, "");
  const css = (PLUGIN_SRC.match(/const CSS = `([\s\S]*?)`;/) || [])[1] || "";
  check("source: no innerHTML / outerHTML / insertAdjacentHTML / document.write", !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
  check("source: no network APIs or hard-coded URLs", !/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|https?:\/\//.test(code));
  const requires = [...code.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1]);
  check("source: require(fs) only inside the DEBUG hook, DEBUG off", requires.every(r => r === "fs") && /const DEBUG = false;/.test(code), requires.join(","));
  check("metadata header v1.3.1, VERSION constant in step", /@name PinnedChannels\b/.test(PLUGIN_SRC) && /@version 1\.3\.1\b/.test(PLUGIN_SRC) && /const VERSION = "1\.3\.1";/.test(PLUGIN_SRC) && /@description /.test(PLUGIN_SRC));
  check("css: no backdrop-filter, no infinite animation", !/backdrop-filter/.test(css) && !/infinite/.test(css));
  // Discord class-name guesses live only in the DOM block at the top
  const domBlock = (code.match(/const DOM = \{[\s\S]*?\n\};/) || [""])[0];
  const outside = code.replace(domBlock, "");
  check("source: every Discord class selector is in the DOM block", domBlock && !/class\*=|class\^=/.test(outside), (outside.match(/.{30}class[*^]=.{30}/g) || []).join(" | "));
  // every CSS selector is scoped under .pc-root
  const clean = css.replace(/\$\{[^}]*\}/g, "0").replace(/\/\*[\s\S]*?\*\//g, "").replace(/@keyframes[^{]*\{[^{}]*(\{[^{}]*\}[^{}]*)*\}/g, "");
  const bad = [];
  const re = /([^{}]+)\{/g;
  let m;
  while ((m = re.exec(clean))) {
    const sel = m[1].trim();
    if (sel.startsWith("@media")) continue;
    for (const part of sel.split(",")) if (!part.trim().startsWith(".pc-root")) bad.push(part.trim());
  }
  check("css: every selector scoped under .pc-root", bad.length === 0, bad.join(" | "));
}

async function tests(browser) {
  let {context, page, errors} = await open(browser);
  let g = await geom(page);
  check("no pins: no row on screen", !g.on && g.bubbles.length === 0);
  check("menus patched: channel, thread, gdm and user menus", await page.evaluate(() => window.__patchCount()) === 4);

  // ---- pinning from the context menus ----
  let labels = await page.evaluate(() => window.fakeMenu("channel-context", {channel: window.fake.ch("201")}).map(i => i.label));
  check("channel menu offers 'Pin to top bar'", labels.length === 1 && labels[0] === "Pin to top bar", labels);
  labels = await page.evaluate(() => window.fakeMenu("channel-context", {channel: window.fake.ch("212")}).map(i => i.label));
  check("category menu: no item", labels.length === 0, labels);
  await pinVia(page, "channel-context", {channel: await page.evaluate(() => window.fake.ch("201"))});
  labels = await page.evaluate(() => window.fakeMenu("channel-context", {channel: window.fake.ch("201")}).map(i => i.label));
  check("after pinning the label reads 'Unpin from top bar'", labels[0] === "Unpin from top bar", labels);
  check("pin toast", (await page.evaluate(() => window.__toasts.map(t => t.text))).includes("Pinned #general to the top bar"));
  await page.evaluate(() => {
    window.menuAction("thread-context", {channel: window.fake.ch("202")});
    window.menuAction("user-context", {user: {id: "u1"}});
    window.menuAction("gdm-context", {channel: window.fake.ch("302")});
  });
  await settle(page, 350); // past the 140 ms pop-in
  g = await geom(page);
  check("4 pins (channel, thread, DM via user menu, group DM) → 4 bubbles in pin order", ids(g) === "201,202,301,302", ids(g));
  check("row inside the header, centred, clear of the title and toolbar", placementOk(g), g);
  check("row hugs the toolbar (right edge 12 px left of its first button)", rightAligned(g), {row: g.row, toolbarLeft: g.toolbarLeft});
  check("bubbles are the topmost element at their centre (clickable above Discord's z-index 100 header)", g.topmost, g.bubbles);
  check("bubbles are 26 px circles, 6 px apart", g.bubbles.every(b => Math.abs(b.w - SIZE) < 0.5 && Math.abs(b.h - SIZE) < 0.5) && g.bubbles.slice(1).every((b, i) => Math.abs(b.x - g.bubbles[i].r - GAP) < 0.6), g.bubbles);
  check("faces: initials for channels/threads, avatar for the DM, icon for the group DM",
    g.bubbles[0].text === "Ge" && g.bubbles[1].text === "AR" && g.bubbles[2].img && g.bubbles[3].img, g.bubbles.map(b => [b.text, b.img]));
  check("active ring on the open channel only", g.bubbles.filter(b => /pc-active/.test(b.cls)).map(b => b.id).join() === "201");
  check("saved: ids with names and server for later restore", JSON.stringify(g.saved.map(p => [p.id, p.guildId, p.name])) ===
    JSON.stringify([["201", "100", "general"], ["202", "100", "api-retry"], ["301", null, "Sam"], ["302", null, "weekend plan"]]), g.saved);
  check("user menu without a DM: no item", (await page.evaluate(() => window.fakeMenu("user-context", {user: {id: "u9"}}).length)) === 0);
  await shot(page, "pinned");

  // ---- unread / mention marks ----
  await page.evaluate(() => { window.fake.unread("202", true); window.fake.mentions("301", 3); });
  await settle(page, 80);
  let marks = await page.evaluate(() => Array.from(document.querySelectorAll(".pc-row .pc-bubble[data-pc-id]")).map(b => { const m = b.querySelector(".pc-mark"); return [b.getAttribute("data-pc-id"), m ? m.className : "", m ? m.textContent : ""]; }));
  check("unread → small dot; mentions → red count badge", JSON.stringify(marks) === JSON.stringify([["201", "", ""], ["202", "pc-mark pc-dot", ""], ["301", "pc-mark pc-badge", "3"], ["302", "", ""]]), marks);
  await page.evaluate(() => window.fake.mute("202", true)); await settle(page, 80);
  check("muted channel: no unread dot", await page.evaluate(() => !document.querySelector('.pc-bubble[data-pc-id="202"] .pc-mark')));
  await page.evaluate(() => window.fake.mute("202", false)); await settle(page, 80);
  await shot(page, "marks");

  // ---- hover card ----
  let b = (await geom(page)).bubbles[1];
  await page.mouse.move(center(b).x, center(b).y);
  await page.waitForTimeout(120);
  const early = await cardNow(page);
  let card = await cardInfo(page);
  check("hover card waits ~280 ms (not shown at 120 ms), then appears below the whole row (never over it)", !early.visible && card.visible && card.y >= (await geom(page)).row.b + 4, {early: early.visible, card});
  check("hover card: name, server › channel › thread, unread", card.visible && /api-retry/.test(card.text) && card.text.includes("Acme Workspace › #general › api-retry") && /Unread messages/.test(card.text), card);
  check("hover card sits below the bubble, inside the window", card.y >= b.b + 4 && card.x >= 8 && card.r <= 1600 - 8, {card, b});
  await shot(page, "hover");
  await page.mouse.move(800, 600); await settle(page, 200);
  check("card hides when the pointer leaves", !(await cardInfo(page, false)).visible);

  // ---- click opens as main ----
  b = (await geom(page)).bubbles[1];
  await page.mouse.click(center(b).x, center(b).y);
  await settle(page, 700);
  g = await geom(page);
  let nav = await page.evaluate(() => window.__nav.slice());
  check("click a thread bubble → router to /channels/100/202", nav[nav.length - 1] === "/channels/100/202", nav);
  check("active ring moves to the thread", g.bubbles.filter(b => /pc-active/.test(b.cls)).map(b => b.id).join() === "202");
  check("header re-created by the switch: row follows and stays clear", placementOk(g) && rightAligned(g), g);
  b = g.bubbles[2];
  await page.mouse.click(center(b).x, center(b).y);
  await settle(page, 700);
  g = await geom(page);
  nav = await page.evaluate(() => window.__nav.slice());
  check("click the DM bubble → /channels/@me/301; shorter DM toolbar, row still hugs it", nav[nav.length - 1] === "/channels/@me/301" && rightAligned(g) && placementOk(g), {nav, g});
  await page.waitForTimeout(1300);
  check("no 'could not open' toast for channels that opened", !(await page.evaluate(() => window.__toasts.some(t => /Could not open/.test(t.text)))));
  await page.evaluate(() => window.fake.select("201")); await settle(page, 700);

  // ---- drag to reorder ----
  g = await geom(page);
  const navBefore = (await page.evaluate(() => window.__nav.length));
  const s0 = center(g.bubbles[0]);
  await page.mouse.move(s0.x, s0.y); await page.mouse.down();
  await page.mouse.move(s0.x + 20, s0.y, {steps: 4});
  await page.mouse.move(s0.x + 2 * (SIZE + GAP) + 3, s0.y, {steps: 6});
  const mid = await page.evaluate(() => { const m = document.querySelector(".pc-drop"), d = document.querySelector(".pc-lifted"); const r = m.getBoundingClientRect();
    return {marker: m.classList.contains("pc-on"), x: r.left + 1, lifted: d && d.getAttribute("data-pc-id"), target: document.querySelector('.pc-bubble[data-pc-id="301"]').getBoundingClientRect().right}; });
  await page.mouse.up(); await settle(page, 250);
  g = await geom(page);
  check("drag the first bubble two slots right → order 202,301,201,302 (drop line shown right of 301 while dragging)", ids(g) === "202,301,201,302" && mid.marker && mid.lifted === "201" && Math.abs(mid.x - (mid.target + GAP / 2)) <= 1.5, {order: ids(g), mid});
  check("reorder saved", g.saved.map(p => p.id).join() === "202,301,201,302");
  check("a drag does not open the channel", (await page.evaluate(() => window.__nav.length)) === navBefore);
  await page.focus('.pc-bubble[data-pc-id="201"]');
  await page.keyboard.press("Alt+ArrowLeft"); await settle(page);
  g = await geom(page);
  check("Alt+Left on a focused bubble moves it left", ids(g) === "202,201,301,302", ids(g));
  await page.keyboard.press("Alt+ArrowRight"); await settle(page);
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await shot(page, "reordered");

  // ---- right-click → Unpin ----
  g = await geom(page);
  b = g.bubbles.find(x => x.id === "302");
  await page.mouse.click(center(b).x, center(b).y, {button: "right"});
  await settle(page);
  const menuLabels = await page.evaluate(() => Array.from(document.querySelectorAll(".mock-menu button, .mock-menu .sub")).map(n => n.getAttribute("data-label") || n.getAttribute("data-submenu")));
  check("right-click a bubble → Open, Rename…, Group ▸ (New group…, Remove from group), Colour…, Unpin", menuLabels.join() === "Open,Rename…,Group,New group…,Remove from group,Colour…,Unpin", menuLabels);
  await shot(page, "bubble-menu");
  await page.click('.mock-menu button[data-label="Unpin"]'); await settle(page);
  g = await geom(page);
  check("Unpin removes the bubble and the saved pin", ids(g) === "202,301,201" && g.saved.map(p => p.id).join() === "202,301,201", {ids: ids(g), saved: g.saved});

  // ---- overflow ----
  await page.evaluate(() => { for (const id of ["203", "204", "205", "206", "207", "208", "209", "210"]) window.menuAction("channel-context", {channel: window.fake.ch(id)}); window.fake.mentions("209", 2); });
  await settle(page);
  g = await geom(page);
  check("11 pins on a wide window: all shown, no +N", g.bubbles.length === 11 && !g.more && placementOk(g), {n: g.bubbles.length, more: g.more});
  await page.setViewportSize({width: 1180, height: 800}); await settle(page, 200);
  g = await geom(page);
  const n = g.bubbles.length, hidden = 11 - n;
  check("narrow window: as many as fit plus +N, never over title or toolbar", n > 0 && n < 11 && g.more && g.more.text === "+" + hidden && placementOk(g), {n, more: g.more, g});
  check("+N shows the hidden pins' mention total", g.more && /pc-has-mention/.test(g.more.cls) && (await page.evaluate(() => document.querySelector(".pc-more .pc-mark").textContent)) === "2");
  await page.mouse.click(center(g.more).x, center(g.more).y); await settle(page);
  let list = await page.evaluate(() => { const l = document.querySelector(".pc-list"); const r = l.getBoundingClientRect(); return {on: l.classList.contains("pc-on"), items: Array.from(l.querySelectorAll(".pc-item-name")).map(n => n.textContent), x: r.left, r: r.right, y: r.top, b: r.bottom}; });
  check("+N opens a list of the hidden pins, inside the window", list.on && list.items.length === hidden && list.items[list.items.length - 1] === "#announcements" && list.x >= 8 && list.r <= 1180 - 8 && list.b <= 800 - 8, list);
  await shot(page, "overflow-list");
  await page.keyboard.press("Escape"); await settle(page);
  check("Esc closes the list", !(await page.evaluate(() => document.querySelector(".pc-list").classList.contains("pc-on"))));
  await page.mouse.click(center(g.more).x, center(g.more).y); await settle(page);
  await page.click(".pc-list .pc-item:last-child"); await settle(page, 700);
  nav = await page.evaluate(() => window.__nav.slice());
  check("clicking a list entry opens it and closes the list", nav[nav.length - 1] === "/channels/100/210" && !(await page.evaluate(() => document.querySelector(".pc-list").classList.contains("pc-on"))), nav.slice(-2));
  g = await geom(page);
  check("+N gets the active ring while a hidden pin is open", g.more && /pc-active/.test(g.more.cls));
  await page.evaluate(() => window.fake.select("201")); await settle(page, 700);

  // ---- layout changes ----
  const wideTitle = "an-extremely-long-channel-name-that-keeps-going-and-going-for-the-test-of-the-header-row-placement";
  await page.evaluate(t => window.fake.title(t), wideTitle); await settle(page, 200);
  g = await geom(page);
  // the title takes what it needs (ellipsis): the row shrinks, and with no room left for even "+N" it hides rather than cover the title
  check("long title (truncated with an ellipsis): row never covers it (fewer bubbles, or hidden when no room at all)",
    g.on ? placementOk(g) : g.titleRight + EDGE + SIZE > g.toolbarLeft - EDGE, {n: g.bubbles.length, more: g.more, titleRight: g.titleRight, row: g.row, tl: g.toolbarLeft});
  await page.setViewportSize({width: 1600, height: 900}); await settle(page, 200);
  await page.evaluate(() => window.fake.title("general-but-with-a-much-longer-name-than-usual-for-a-channel")); await settle(page, 200);
  g = await geom(page);
  check("medium-long title on a wide window: row shrinks to fit beside it (+N)", g.on && placementOk(g) && g.more && g.bubbles.length < 11, {n: g.bubbles.length, more: g.more, titleRight: g.titleRight, row: g.row});
  await page.evaluate(() => window.fake.title("general")); await settle(page, 200);
  let before = await geom(page);
  await page.evaluate(() => document.documentElement.setAttribute("data-cv-nosidebar", "")); await settle(page, 200);
  g = await geom(page);
  check("sidebar hidden: header widens to the left; row still hugs the toolbar", g.header.x < before.header.x - 300 && rightAligned(g) && placementOk(g), {before: before.header, after: g.header});
  await page.evaluate(() => document.documentElement.removeAttribute("data-cv-nosidebar")); await settle(page, 200);
  await page.evaluate(() => window.fake.panes(420)); await settle(page, 200);
  g = await geom(page);
  const paneBox = await page.evaluate(() => { const r = document.querySelector(".cp-root").getBoundingClientRect(); return {x: r.left, y: r.top, r: r.right, b: r.bottom}; });
  check("ChannelPanes pane open (content padding-right): row follows the toolbar left, not over the pane", rightAligned(g) && placementOk(g) && g.row.r <= paneBox.x && g.toolbarLeft < before.toolbarLeft - 400, {g: g.row, paneBox, tl: g.toolbarLeft});
  check("pane header is not used (bubbles only in the main header)", await page.evaluate(() => !document.querySelector(".cp-root .pc-bubble")) && g.row.y < 100 && g.row.x < paneBox.x);
  await shot(page, "with-pane");
  // a pane-like header further LEFT than the main one must still be ignored
  await page.evaluate(() => {
    const r = document.querySelector(".cp-root"); r.style.right = "auto"; r.style.left = "0px"; r.style.top = "33px";
  });
  await page.evaluate(() => { window.plugin.found = null; window.plugin.layout(); }); await settle(page);
  g = await geom(page);
  check("a .cp-root header left of the main header is still ignored", placementOk(g), g.row);
  await page.evaluate(() => window.fake.panes(0)); await settle(page, 200);
  await page.evaluate(() => window.fake.select("211")); await settle(page, 700);
  g = await geom(page);
  check("voice view (no header): row hidden", !g.on);
  await page.evaluate(() => window.fake.select("201")); await settle(page, 700);
  g = await geom(page);
  check("back to a text channel: row back", g.on && placementOk(g));
  await page.evaluate(() => window.fake.layerHidden(true)); await page.waitForTimeout(650);
  check("settings layer over the app (base layer aria-hidden): row hidden", !(await geom(page)).on);
  await page.evaluate(() => window.fake.layerHidden(false)); await page.waitForTimeout(650);
  check("settings closed: row back", (await geom(page)).on);
  await page.evaluate(() => window.fake.orbs()); await settle(page);
  g = await geom(page);
  const orbs = await page.evaluate(() => Array.from(document.querySelectorAll(".fake-orb")).map(o => { const r = o.getBoundingClientRect(); return {x: r.left, y: r.top, r: r.right, b: r.bottom}; }));
  check("no overlap with the Usage/Health/Controls circles (server header and title-bar docks)", orbs.every(o => !overlaps(o, g.row)));
  await page.evaluate(() => window.fake.rerender()); await settle(page, 700);
  check("header element replaced without a channel switch: picked up by the next poll", placementOk(await geom(page)));
  check("no page errors (main run)", errors.length === 0, errors.join("; "));

  // ---- stop() / start() ----
  const stopped = await page.evaluate(() => {
    const listenersBefore = window.__listenerCount();
    window.plugin.stop();
    const out = {listenersBefore, nodes: document.querySelectorAll('[class*="pc-"]').length, style: !!document.getElementById("bd-style-PinnedChannels"),
      patches: window.__patchCount(), listeners: window.__listenerCount(), intervals: window.__activeIntervals.size};
    window.dispatchEvent(new Event("resize"));
    window.fake.unread("201", true); window.fake.select("203");
    return out;
  });
  await settle(page, 300);
  const after = await page.evaluate(() => document.querySelectorAll('[class*="pc-"]').length);
  check("stop(): no elements, no style, menus unpatched, store listeners and intervals gone", stopped.nodes === 0 && !stopped.style && stopped.patches === 0 && stopped.listeners === 0 && stopped.intervals === 0 && stopped.listenersBefore > 0 && after === 0, stopped);
  await page.evaluate(() => { window.fake.select("201"); window.plugin.start(); }); await settle(page, 300);
  g = await geom(page);
  check("start() again restores the pins in order", g.order.join() === "202,301,201,203,204,205,206,207,208,209,210" && g.on, g.order);
  check("no page errors (stop/start)", errors.length === 0, errors.join("; "));
  await context.close();

  // ---- startup before Discord has loaded the server's channels ----
  const state = {pins: [
    {id: "201", guildId: "100", type: 0, name: "general", guildName: "Acme Workspace"},
    {id: "501", guildId: "100", type: 0, name: "late-loader", guildName: "Acme Workspace"},
    {id: "402", guildId: "100", type: 11, name: "archived-but-reachable", parentName: "general", guildName: "Acme Workspace"},
    {id: "403", guildId: "100", type: 11, name: "gone-thread", parentName: "general", guildName: "Acme Workspace"},
    {id: "nope"}, {id: "201"},
  ]};
  ({context, page, errors} = await open(browser, {state, loaded: false, selected: "301"}));
  await settle(page, 300); // on a DM (loaded); the server's channels are not in the store yet
  g = await geom(page);
  check("startup, channels not loaded yet: every saved pin kept and drawn from its saved name, none dimmed", ids(g) === "201,501,402,403" && g.bubbles.every(b => !/pc-missing/.test(b.cls)) && g.bubbles[0].text === "Ge", g.bubbles.map(b => [b.id, b.cls, b.text]));
  check("startup: nothing dropped from the saved state (only the invalid / duplicate entries)", g.saved && g.saved.map(p => p.id).join() === "201,501,402,403", g.saved);
  await page.evaluate(() => { window.fake.loadGuild(); window.fake.select("201"); }); await settle(page, 700);
  await page.evaluate(() => { for (let i = 0; i < 40; i++) window.plugin.poll(); }); await settle(page, 150);
  g = await geom(page);
  const dim = g.bubbles.filter(b => /pc-missing/.test(b.cls)).map(b => b.id).join();
  check("after the grace (~20 s of polls): only the two threads still absent from the store are dimmed, and kept", dim === "402,403" && g.saved.map(p => p.id).join() === "201,501,402,403", {dim, saved: g.saved && g.saved.map(p => p.id)});
  b = g.bubbles.find(x => x.id === "403");
  await page.mouse.move(center(b).x, center(b).y); await settle(page, 200);
  card = await cardInfo(page);
  check("dimmed pin's card says it is not loaded", /Not loaded/.test(card.text), card.text);
  await page.mouse.click(center(b).x, center(b).y);
  await page.waitForTimeout(1900);
  let toasts = await page.evaluate(() => window.__toasts.map(t => t.text));
  nav = await page.evaluate(() => window.__nav.slice());
  check("unloaded thread Discord cannot open: tried by saved server id, then a toast", nav[nav.length - 1] === "/channels/100/403" && toasts.some(t => /Could not open gone-thread/.test(t)), {nav, toasts});
  await shot(page, "missing");
  b = g.bubbles.find(x => x.id === "402");
  await page.mouse.click(center(b).x, center(b).y);
  await page.waitForTimeout(1900);
  toasts = await page.evaluate(() => window.__toasts.map(t => t.text));
  const sel = await page.evaluate(() => window.BdApi.Webpack.getStore("SelectedChannelStore").getChannelId());
  check("unloaded thread Discord can open: navigates, no toast", sel === "402" && !toasts.some(t => /archived-but-reachable/.test(t)), {sel, toasts});
  check("no page errors (startup)", errors.length === 0, errors.join("; "));
  await context.close();

  // ---- reduced motion ----
  ({context, page, errors} = await open(browser, {state: {pins: [{id: "201", guildId: "100", type: 0, name: "general"}]}, reducedMotion: "reduce"}));
  const rm = await page.evaluate(() => ({a: getComputedStyle(document.querySelector(".pc-bubble[data-pc-id]")).animationName, t: getComputedStyle(document.querySelector(".pc-card")).transitionDuration}));
  check("prefers-reduced-motion: no pop-in, no card fade", rm.a === "none" && /^0s/.test(rm.t), rm);
  await context.close();
}

// ---- v1.1: short names, pills, groups, colours, collapse, drag between groups, overflow sections ----
const P = id => '.pc-row .pc-bubble[data-pc-id="' + id + '"]';
// A computed colour (rgb(...) or color(srgb ...)) matches [r, g, b] in 0-255 within 1.
function rgbIs(text, rgb) {
  const m = /color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/.exec(text) || /rgba?\((\d+), (\d+), (\d+)/.exec(text);
  if (!m) return false;
  const v = m.slice(1, 4).map(Number).map(x => /color\(srgb/.test(text) ? x * 255 : x);
  return v.every((x, i) => Math.abs(x - rgb[i]) <= 1);
}
async function ui(page) {
  const box = sel => page.locator(sel).first().boundingBox();
  const at = async (sel, button, dx = 0) => { const b = await box(sel); await page.mouse.click(b.x + b.width / 2 + dx, b.y + b.height / 2, {button: button || "left"}); await settle(page, 140); };
  const chip = name => page.evaluate(n => { const c = Array.from(document.querySelectorAll(".pc-row .pc-chip")).find(x => x.querySelector(".pc-chip-name").textContent === n); return c ? '.pc-row .pc-chip[data-pc-group="' + c.getAttribute("data-pc-group") + '"]' : null; }, name);
  const menu = async label => { await page.click('.mock-menu button[data-label="' + label + '"]'); await settle(page, 160); };
  const labels = () => page.evaluate(() => Array.from(document.querySelectorAll(".mock-menu button, .mock-menu .sub")).map(n => (n.getAttribute("data-label") || n.getAttribute("data-submenu")) + (n.disabled ? "(off)" : "") + (n.getAttribute("data-checked") === "true" ? "(✓)" : "")));
  const closeMenu = async () => { await page.mouse.click(900, 700); await settle(page, 80); };
  const edit = () => page.evaluate(() => { const e = document.querySelector(".pc-edit"); if (!e) return null; const r = e.getBoundingClientRect(), i = e.querySelector("input");
    return {x: r.left, y: r.top, r: r.right, b: r.bottom, value: i.value, placeholder: i.placeholder, focused: document.activeElement === i, title: e.querySelector(".pc-edit-title").textContent}; });
  const saved = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__store.PinnedChannels.state)));
  const rename = async (sel, text) => { await at(sel, "right"); await menu("Rename…"); await page.keyboard.type(text); await page.keyboard.press("Enter"); await settle(page, 250); };
  const newGroup = async (id, name) => { await at(P(id), "right"); await menu("New group…"); await page.keyboard.type(name); await page.keyboard.press("Enter"); await settle(page, 300); };
  const drag = async (sel, x) => { const b = await box(sel); const y = b.y + b.height / 2; await page.mouse.move(b.x + b.width / 2, y); await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 + (x > b.x ? 8 : -8), y, {steps: 3}); await page.mouse.move(x, y, {steps: 8}); await settle(page, 60); await page.mouse.up(); await settle(page, 300); };
  return {box, at, chip, menu, labels, closeMenu, edit, saved, rename, newGroup, drag};
}

async function featureTests(browser) {
  let {context, page, errors} = await open(browser);
  const U = await ui(page);
  await page.evaluate(() => {
    for (const id of ["201", "202", "203", "204"]) window.menuAction("channel-context", {channel: window.fake.ch(id)});
    window.menuAction("user-context", {user: {id: "u1"}});
    window.menuAction("gdm-context", {channel: window.fake.ch("302")});
  });
  await settle(page, 400);
  let g = await geom(page);
  check("v1.1 setup: 6 ungrouped pins in pin order", g.seq === "201 202 203 204 301 302", g.seq);

  // ---- rename ----
  await U.at(P("201"), "right"); await U.menu("Rename…");
  let e = await U.edit(), b = await U.box(P("201"));
  check("Rename… opens our inline editor under the bubble, focused, placeholder = automatic initials", e && e.focused && e.y >= b.y + b.height + 4 && e.placeholder === "Ge" && /Short name for #general/.test(e.title), e);
  await page.keyboard.type("abcdefg");
  e = await U.edit();
  check("editor keeps at most 5 characters", e.value === "abcde", e.value);
  await page.keyboard.press("Enter"); await settle(page, 300);
  const pill = id => page.evaluate(sel => { const n = document.querySelector(sel), f = n.querySelector(".pc-face"), r = n.getBoundingClientRect(), fr = f.getBoundingClientRect(), m = n.querySelector(".pc-mark");
    return {w: r.width, h: r.height, x: r.left, r: r.right, y: r.top, text: f.textContent, faceW: fr.width, pill: n.classList.contains("pc-pill"), img: !!n.querySelector("img"), fits: n.scrollWidth <= n.clientWidth + 0.5,
      mark: m ? {cls: m.className, text: m.textContent, x: m.getBoundingClientRect().left, r: m.getBoundingClientRect().right} : null, shadow: getComputedStyle(n).boxShadow, border: getComputedStyle(n).borderTopColor, bg: getComputedStyle(n).backgroundImage + " " + getComputedStyle(n).backgroundColor,
      color: getComputedStyle(n).color, weight: getComputedStyle(n).fontWeight, active: n.classList.contains("pc-active")}; }, P(id));
  let p1 = await pill("201");
  check("Enter saves: a 5-letter name is a pill, 26 tall, as wide as its text (+7 px padding each side)", p1.pill && p1.text === "abcde" && Math.abs(p1.h - 26) < 0.5 && p1.w > 34 && Math.abs(p1.w - (p1.faceW + 14)) <= 1 && p1.fits, p1);
  check("short name saved with the pin", (await U.saved()).pins[0].short === "abcde");
  await U.rename(P("201"), "Gen");
  check("rename again (old text pre-selected and replaced): 3 letters, still a pill", (await pill("201")).text === "Gen" && (await pill("201")).pill);
  await U.at(P("202"), "right"); await U.menu("Rename…"); await page.keyboard.type("ZZ"); await page.keyboard.press("Escape"); await settle(page, 200);
  check("Esc cancels: editor gone, name unchanged", !(await U.edit()) && (await pill("202")).text === "AR" && !(await U.saved()).pins[1].short);
  await U.at(P("202"), "right"); await U.menu("Rename…"); await page.keyboard.type("Q"); await page.mouse.click(900, 700); await settle(page, 200);
  check("click outside cancels too", !(await U.edit()) && (await pill("202")).text === "AR");
  await U.rename(P("202"), "OP");
  check("2 letters stay a circle", (await pill("202")).text === "OP" && !(await pill("202")).pill && Math.abs((await pill("202")).w - 26) < 0.5);
  await U.at(P("202"), "right"); await U.menu("Rename…"); await page.keyboard.press("Backspace"); await page.keyboard.press("Enter"); await settle(page, 250);
  check("empty name = back to automatic initials (removed from saved data)", (await pill("202")).text === "AR" && !("short" in (await U.saved()).pins[1]));
  await U.rename(P("301"), "Sami");
  p1 = await pill("301");
  check("a DM with a short name shows the name instead of the avatar", p1.text === "Sami" && !p1.img && p1.pill, p1);
  await page.evaluate(() => window.fake.mentions("301", 4)); await settle(page, 120);
  p1 = await pill("301");
  check("mention badge sits on the pill's top-right edge", p1.mark && p1.mark.cls === "pc-mark pc-badge" && p1.mark.text === "4" && p1.mark.x > p1.x + p1.w / 2 && Math.abs(p1.mark.r - (p1.r + 6)) <= 1, p1);
  await page.evaluate(() => window.fake.select("301")); await settle(page, 700);
  p1 = await pill("301");
  check("open ungrouped pin = a calm filled pill (light glass fill + hairline, no outer halo)", p1.active && !/3\.5px/.test(p1.shadow) && /rgba\(255, 255, 255, 0\.2\)/.test(p1.bg) && rgbIs(p1.color, [255, 255, 255]), {shadow: p1.shadow, bg: p1.bg});
  await page.evaluate(() => { window.fake.select("201"); window.fake.unread("202", true); }); await settle(page, 700);
  check("unread dot on a circle next to pills", (await pill("202")).mark && (await pill("202")).mark.cls === "pc-mark pc-dot");
  const rd = await pill("203"), un = await pill("202"); // 203: read, not open; 202: unread
  check("read vs unread at a glance: read = dim grey, medium; unread = white, bold", rd.weight === "500" && rgbIs(rd.color, [169, 178, 187]) && un.weight === "700" && rgbIs(un.color, [255, 255, 255]), {read: [rd.weight, rd.color], unread: [un.weight, un.color]});
  g = await geom(page);
  const span = await page.evaluate(() => { const shown = Array.from(document.querySelectorAll(".pc-row > .pc-bubble, .pc-row > .pc-chip, .pc-row .pc-cap")).filter(n => getComputedStyle(n).display !== "none").map(n => n.getBoundingClientRect());
    return {x: Math.min(...shown.map(r => r.left)), r: Math.max(...shown.map(r => r.right))}; });
  check("pills: the row is exactly as wide as its measured items (no slack, no overhang); inside the header, clear of title and toolbar", placementOk(g) && rightAligned(g) && Math.abs(span.x - g.row.x) <= 1 && Math.abs(span.r - g.row.r) <= 1, {row: g.row, span});
  await shot(page, "v13-pills");

  // ---- groups ----
  await U.at(P("203"), "right");
  let L = await U.labels();
  check("Group submenu for an ungrouped pin: New group…, Remove from group (disabled)", L.join() === "Open,Rename…,Group,New group…,Remove from group(off),Colour…,Unpin", L);
  await U.menu("New group…");
  e = await U.edit();
  check("New group… asks for the group's name in the inline editor", e && e.focused && /New group with #cli-tools/.test(e.title) && e.placeholder === "Group 1", e);
  await page.keyboard.type("Work"); await page.keyboard.press("Enter"); await settle(page, 300);
  g = await geom(page);
  let st = await U.saved();
  check("group created: ungrouped pins first, then the chip and its pin", g.seq === "201 202 204 301 302 g:Work 203", g.seq);
  check("group saved with a preset colour; pin points at it", st.groups.length === 1 && st.groups[0].name === "Work" && st.groups[0].color === "#3fcf8e" && st.pins.find(x => x.id === "203").group === st.groups[0].id, st.groups);
  const col = id => page.evaluate(sel => { const n = document.querySelector(sel); return n ? {colored: n.classList.contains("pc-colored"), color: n.style.getPropertyValue("--pc-color"), border: getComputedStyle(n).borderTopColor,
    text: getComputedStyle(n).color, shadow: getComputedStyle(n).boxShadow, inCap: n.classList.contains("pc-in-cap")} : null; }, id);
  check("a pin inside a group is a flat segment (no outline of its own); its read text is tinted by the group colour", (c => c.colored && c.inCap && c.color === "#3fcf8e" && c.shadow === "none" && rgbIs(c.text, [142, 185, 176]))(await col(P("203"))), await col(P("203")));
  await U.at(P("204"), "right"); await U.menu("Work");
  g = await geom(page);
  check("Group ▸ Work moves a pin into the group (at its end)", g.seq === "201 202 301 302 g:Work 203 204", g.seq);
  await U.at(P("204"), "right");
  L = await U.labels();
  check("Group submenu ticks the current group; Remove from group enabled; no Colour… for a grouped pin", L.includes("Work(✓)") && L.includes("Remove from group") && !L.includes("Colour…"), L);
  await U.closeMenu();
  await U.newGroup("302", "Chat");
  g = await geom(page); st = await U.saved();
  check("second group: after the first, next unused preset colour", g.seq === "201 202 301 g:Work 203 204 g:Chat 302" && st.groups.map(x => x.name + x.color).join() === "Work#3fcf8e,Chat#2dd4bf", {seq: g.seq, groups: st.groups});
  let bx = await U.box(P("203"));
  await page.mouse.move(bx.x + 13, bx.y + 13); await settle(page, 220);
  let card = await cardInfo(page);
  check("hover card shows the group", card.visible && /Group: Work/.test(card.text), card.text);
  await page.mouse.move(900, 700); await settle(page, 150);
  check("group labels sit in the row, centred, never over the title/toolbar", placementOk(g) && g.chips.every(c => Math.abs(c.h - 22) < 0.5), g.chips);
  const lab = await page.evaluate(() => { const c = document.querySelector(".pc-row .pc-chip"), cs = getComputedStyle(c), seg = getComputedStyle(document.querySelector(".pc-row .pc-in-cap"));
    return {size: parseFloat(cs.fontSize), segSize: parseFloat(seg.fontSize), upper: cs.textTransform, spacing: cs.letterSpacing, chevron: getComputedStyle(c, "::after").transform}; });
  check("group label is quieter than the pins: smaller, spaced capitals, with a fold chevron", lab.size < lab.segSize && lab.upper === "uppercase" && lab.spacing !== "normal" && lab.chevron !== "none", lab);
  let cb = capsOk(g);
  check("capsules: two groups + ungrouped pins; each capsule hugs exactly its label and pins, 2 px inside, 10 px between sections, in the 32 px band", cb.length === 0 && g.caps.length === 2, cb.concat([JSON.stringify(g.caps)]));
  await shot(page, "v13-groups");

  // ---- colours ----
  await U.at(await U.chip("Work"), "right");
  check("chip menu: Rename…, Colour…, Collapse, Ungroup", (await U.labels()).join() === "Rename…,Colour…,Collapse,Ungroup", await U.labels());
  await U.menu("Colour…");
  const pop = await page.evaluate(() => { const c = document.querySelector(".pc-colors"); return c ? {swatches: Array.from(c.querySelectorAll(".pc-swatch[data-color]")).map(s => s.getAttribute("data-color")), custom: !!c.querySelector('input[type="color"]'), current: (c.querySelector(".pc-current") || {}).getAttribute ? c.querySelector(".pc-current").getAttribute("data-color") : null} : null; });
  check("Colour… opens 8 preset swatches + a custom picker (current marked; no 'none' for groups)", pop && pop.swatches.length === 8 && pop.custom && pop.current === "#3fcf8e" && !pop.swatches.includes(""), pop);
  await shot(page, "v13-colours");
  await page.click('.pc-colors .pc-swatch[data-color="#a78bfa"]'); await settle(page, 200);
  st = await U.saved();
  check("swatch click recolours the group: chip and its bubbles; saved; picker closes", st.groups[0].color === "#a78bfa" && (await col(P("204"))).color === "#a78bfa" && (await col(await U.chip("Work"))).color === "#a78bfa" && !(await page.$(".pc-colors")), st.groups[0]);
  await U.at(await U.chip("Work"), "right"); await U.menu("Colour…");
  await page.evaluate(() => { const i = document.querySelector('.pc-colors input[type="color"]'); i.value = "#123456"; i.dispatchEvent(new Event("input", {bubbles: true})); i.dispatchEvent(new Event("change", {bubbles: true})); });
  await settle(page, 200);
  check("custom colour picker sets any colour", (await U.saved()).groups[0].color === "#123456" && (await col(P("203"))).color === "#123456" && !(await page.$(".pc-colors")));
  await U.at(await U.chip("Work"), "right"); await U.menu("Colour…"); await page.click('.pc-colors .pc-swatch[data-color="#a78bfa"]'); await settle(page, 150);
  await U.at(P("201"), "right"); await U.menu("Colour…");
  check("an ungrouped pin's colour picker also offers 'none'", await page.evaluate(() => !!document.querySelector('.pc-colors .pc-swatch-none[data-color=""]')));
  await page.click('.pc-colors .pc-swatch[data-color="#f472b6"]'); await settle(page, 200);
  check("ungrouped pin gets its own colour (saved on the pin)", (await col(P("201"))).color === "#f472b6" && (await U.saved()).pins.find(x => x.id === "201").color === "#f472b6");
  await U.at(P("201"), "right"); await U.menu("Colour…"); await page.click('.pc-colors .pc-swatch-none'); await settle(page, 200);
  check("'none' removes it", !(await col(P("201"))).colored && !("color" in (await U.saved()).pins.find(x => x.id === "201")));
  await U.at(P("201"), "right"); await U.menu("Colour…"); await page.click('.pc-colors .pc-swatch[data-color="#f472b6"]'); await settle(page, 150);
  await page.evaluate(() => window.fake.select("203")); await settle(page, 700);
  p1 = await pill("203");
  const fill = /rgba?\((\d+), (\d+), (\d+)/.exec(p1.bg.split(") ").pop() || "") || /color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/.exec(p1.bg);
  const fv = fill ? fill.slice(1, 4).map(Number).map(v => v <= 1 && /srgb/.test(p1.bg) ? v * 255 : v) : null;
  check("open pin inside a group: filled with the group colour (violet-leaning fill), white text, no outer halo", p1.active && !/3\.5px/.test(p1.shadow) && rgbIs(p1.color, [255, 255, 255]) && fv && fv[2] > fv[1] + 10 && fv[0] > fv[1],
    {bg: p1.bg, shadow: p1.shadow, color: p1.color});
  g = await geom(page);
  const capW = g.caps.find(c => c.gid === g.chips.find(x => x.name === "Work").gid);
  check("open pin's fill sits inside its capsule, and the pin is on top (clickable)", capsOk(g).length === 0 && p1.y >= capW.y + 2 && p1.y + p1.h <= capW.b - 2 && await page.evaluate(() => {
    const n = document.querySelector('.pc-bubble[data-pc-id="203"]'), r = n.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + 1); return !!h && n.contains(h); }), {cap: capW, pin: p1.y, bad: capsOk(g)});
  await shot(page, "v13-active");
  await page.evaluate(() => window.fake.select("201")); await settle(page, 700);

  // ---- collapse ----
  await page.evaluate(() => { window.fake.mentions("203", 1); window.fake.mentions("204", 2); }); await settle(page, 120);
  await U.at(await U.chip("Work"));
  g = await geom(page); st = await U.saved();
  let wk = g.chips.find(c => c.name === "Work");
  check("click the chip: group collapses to the chip with its count and summed mentions (saved)", g.seq === "201 202 301 g:Work g:Chat 302" && wk.countShown && wk.count === "2" && wk.mark === "pc-mark pc-badge" && wk.markText === "3" && st.groups[0].collapsed === true, {seq: g.seq, wk});
  bx = await U.box(await U.chip("Work"));
  await page.mouse.move(bx.x + bx.width / 2, bx.y + 10); await settle(page, 220);
  card = await cardInfo(page);
  check("chip hover card: group name, pin count, mentions", card.visible && /Work/.test(card.text) && /2 pinned · collapsed/.test(card.text) && /3 mentions/.test(card.text), card.text);
  await page.mouse.move(900, 700);
  await page.evaluate(() => window.fake.select("204")); await settle(page, 700);
  check("collapsed chip takes the active halo when one of its pins is open", /pc-active/.test((await geom(page)).chips.find(c => c.name === "Work").cls));
  g = await geom(page);
  const wkc = g.chips.find(c => c.name === "Work"), wcap = g.caps.find(c => c.gid === wkc.gid);
  check("collapsed group = compact capsule with just the label + count (+ marks over its rim)", capsOk(g).length === 0 && wcap && Math.abs(wcap.w - (wkc.w + 5 + 4)) <= 1 && !g.bubbles.some(b => b.gid === wkc.gid), {wcap, wkc, bad: capsOk(g)});
  await shot(page, "v13-collapsed");
  await page.evaluate(() => window.fake.select("201")); await settle(page, 700);
  await U.at(await U.chip("Work"));
  g = await geom(page); wk = g.chips.find(c => c.name === "Work");
  check("click again: expands; chip drops the count and marks (the bubbles show their own)", g.seq === "201 202 301 g:Work 203 204 g:Chat 302" && !wk.countShown && wk.mark === "" && (await U.saved()).groups[0].collapsed === false, {seq: g.seq, wk});

  // ---- drag between groups, chip drag ----
  bx = await U.box(await U.chip("Work"));
  await U.drag(P("302"), bx.x + bx.width / 2);
  g = await geom(page); st = await U.saved();
  check("drag a pin onto another group's chip: it joins that group; the emptied group goes", g.seq === "201 202 301 g:Work 203 204 302" && st.groups.length === 1, {seq: g.seq, groups: st.groups});
  check("capsule grows to take the dropped pin; the emptied capsule is gone", capsOk(g).length === 0 && g.caps.length === 1, capsOk(g));
  bx = await U.box(P("202"));
  await U.drag(P("204"), bx.x + 4);
  g = await geom(page); st = await U.saved();
  check("drag a grouped pin next to an ungrouped one: it leaves the group and lands there", g.seq === "201 204 202 301 g:Work 203 302" && !st.pins.find(x => x.id === "204").group, g.seq);
  await U.newGroup("301", "Chat");
  g = await geom(page);
  check("new group again", g.seq === "201 204 202 g:Work 203 302 g:Chat 301", g.seq);
  bx = await U.box(await U.chip("Work"));
  await U.drag(await U.chip("Chat"), bx.x + 2);
  g = await geom(page); st = await U.saved();
  check("drag a chip before another group: whole groups reorder (saved); no collapse from the drag", g.seq === "201 204 202 g:Chat 301 g:Work 203 302" && st.groups.map(x => x.name).join() === "Chat,Work" && st.groups.every(x => !x.collapsed), {seq: g.seq, groups: st.groups});
  check("capsules follow the reorder", capsOk(g).length === 0 && g.caps.length === 2, capsOk(g));
  bx = await U.box(P("302"));
  await U.drag(P("203"), bx.x + bx.width - 3);
  check("drag within a group reorders inside it", (await geom(page)).seq === "201 204 202 g:Chat 301 g:Work 302 203", (await geom(page)).seq);
  await page.focus(P("302")); await page.keyboard.press("Alt+ArrowRight"); await settle(page, 150);
  g = await geom(page);
  check("Alt+Right moves within the section", g.seq === "201 204 202 g:Chat 301 g:Work 203 302", g.seq);
  await page.keyboard.press("Alt+ArrowRight"); await settle(page, 150);
  check("Alt+Right at the section's end stays (never jumps into another section)", (await geom(page)).seq === "201 204 202 g:Chat 301 g:Work 203 302");
  await page.focus(await U.chip("Work")); await page.keyboard.press("Alt+ArrowLeft"); await settle(page, 150);
  check("Alt+Left on a chip moves the whole group", (await geom(page)).seq === "201 204 202 g:Work 203 302 g:Chat 301", (await geom(page)).seq);
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await U.at(await U.chip("Chat"), "right"); await U.menu("Rename…");
  e = await U.edit();
  check("chip Rename… pre-fills the group name", e && e.value === "Chat" && e.focused, e);
  await page.keyboard.type("LongGroupName");
  e = await U.edit();
  check("group names keep at most 8 characters", e.value === "LongGrou", e.value);
  await page.keyboard.press("Enter"); await settle(page, 250);
  check("group renamed", (await geom(page)).chips.some(c => c.name === "LongGrou") && (await U.saved()).groups[1].name === "LongGrou");
  await U.at(await U.chip("LongGrou"), "right"); await U.menu("Ungroup");
  g = await geom(page); st = await U.saved();
  check("Ungroup: pins stay (appended to the ungrouped section), the group goes", g.seq === "201 204 202 301 g:Work 203 302" && st.groups.length === 1 && st.pins.length === 6, {seq: g.seq, n: st.pins.length});
  await shot(page, "v13-ungroup");

  // ---- overflow with groups ----
  await page.evaluate(() => {
    for (const id of ["205", "206", "207", "208", "209", "210"]) window.menuAction("channel-context", {channel: window.fake.ch(id)});
    const gr = window.plugin.newGroupWith("205", "Infra");
    for (const id of ["206", "207", "208", "209", "210"]) window.plugin.setGroup(id, gr.id);
    window.fake.mentions("209", 2);
  });
  // find a width where a capsule is cut by the overflow: it must close right after its last visible pin
  let partial = null;
  for (let w = 1600; w >= 1100 && !partial; w -= 12) {
    await page.setViewportSize({width: w, height: 800}); await settle(page, 60);
    const gg = await geom(page);
    const cut = (gg.caps || []).find(c => { const all = gg.groups.find(x => x.id === c.gid); const vis = gg.bubbles.filter(b => b.gid === c.gid).length;
      return all && !all.collapsed && vis > 0 && vis < (gg.saved || []).filter(p => p.group === c.gid).length; });
    if (cut) partial = {w, g: gg, cut};
  }
  if (partial) {
    const vis = partial.g.bubbles.filter(b => b.gid === partial.cut.gid);
    check("a capsule cut by the overflow closes right after its last visible pin (+N outside it)", capsOk(partial.g).length === 0 && Math.abs(partial.cut.r - (Math.max(...vis.map(v => v.r)) + 3)) <= 1 && partial.g.more && partial.g.more.x >= partial.cut.r + 9,
      {w: partial.w, cut: partial.cut, bad: capsOk(partial.g)});
    await shot(page, "v13-overflow-row");
  } else check("a capsule cut by the overflow closes right after its last visible pin (+N outside it)", false, "no width produced a partly hidden capsule");
  await page.setViewportSize({width: 1180, height: 800}); await settle(page, 300);
  g = await geom(page);
  const shownChip = g.seq.split(" ").filter(x => x !== "+").pop();
  let hiddenCount = await page.evaluate(() => window.plugin.hiddenPins.length);
  check("narrow window with groups: overflow from the right, +N = hidden pins, never ends on a lone expanded chip", g.more && g.more.text === "+" + hiddenCount && hiddenCount > 0 && !/^g:/.test(shownChip) && placementOk(g) && capsOk(g).length === 0, {seq: g.seq, more: g.more, hiddenCount});
  await U.at(".pc-more");
  let list = await page.evaluate(() => ({heads: Array.from(document.querySelectorAll(".pc-list .pc-list-head-name")).map(n => n.textContent), items: document.querySelectorAll(".pc-list .pc-item").length,
    headColor: (h => h ? h.style.getPropertyValue("--pc-color") : null)(document.querySelector(".pc-list .pc-list-head"))}));
  check("+N list shows the hidden pins under a header per group (in the group's colour)", list.heads.includes("Infra") && list.items === hiddenCount && list.headColor, list);
  await shot(page, "v13-overflow");
  await page.keyboard.press("Escape"); await settle(page, 120);
  await page.evaluate(() => { const gr = window.plugin.groups.find(x => x.name === "Infra"); window.plugin.setCollapsed(gr.id, true); });
  await settle(page, 300);
  g = await geom(page);
  hiddenCount = await page.evaluate(() => window.plugin.hiddenPins.length);
  const infraHidden = !g.seq.includes("g:Infra");
  if (g.more) await U.at(".pc-more");
  list = await page.evaluate(() => ({heads: Array.from(document.querySelectorAll(".pc-list .pc-list-head-name")).map(n => n.textContent), items: Array.from(document.querySelectorAll(".pc-list .pc-item")).map(n => n.getAttribute("data-pc-id"))}));
  check("a collapsed group pushed into overflow lists all its pins under its header; no capsule left behind for it", capsOk(g).length === 0 && infraHidden && list.heads.includes("Infra") && ["205", "206", "207", "208", "209", "210"].every(id => list.items.includes(id)) && list.items.length === hiddenCount, {seq: g.seq, list, hiddenCount});
  await page.keyboard.press("Escape");
  await page.evaluate(() => { const gr = window.plugin.groups.find(x => x.name === "Infra"); window.plugin.setCollapsed(gr.id, false); });
  await page.setViewportSize({width: 1600, height: 900}); await settle(page, 300);

  // ---- persistence: stop / start ----
  const before = {seq: (await geom(page)).seq, st: await U.saved()};
  await page.evaluate(() => { window.plugin.stop(); window.plugin.start(); }); await settle(page, 400);
  const after = {seq: (await geom(page)).seq, st: await U.saved()};
  const plain = st => JSON.stringify({pins: st.pins.map(x => [x.id, x.short || "", x.color || "", x.group || ""]), groups: st.groups});
  check("stop/start: groups, names, colours, collapse and order all restored", after.seq === before.seq && plain(after.st) === plain(before.st) && after.st.version === 2, {before: before.seq, after: after.seq});
  check("no page errors (v1.1 features)", errors.length === 0, errors.join("; "));
  await context.close();
}

// ---- old saved data (v1.0.0 shape) and odd v2 data ----
async function migrationTests(browser) {
  const v1 = {pins: [
    {id: "203", guildId: "100", type: 0, name: "cli-tools", parentName: "", guildName: "Acme Workspace", recipients: []},
    {id: "202", guildId: "100", type: 11, name: "api-retry", parentName: "general", guildName: "Acme Workspace", recipients: []},
    {id: "301", guildId: null, type: 1, name: "Sam", parentName: "", guildName: "", recipients: ["u1"]},
    {id: "201", guildId: "100", type: 0, name: "general", parentName: "", guildName: "Acme Workspace", recipients: []},
  ]};
  let {context, page, errors} = await open(browser, {state: v1});
  await settle(page, 400);
  let g = await geom(page);
  const saves = await page.evaluate(() => window.__saves);
  check("v1.0.0 saved data loads unchanged: same pins, same order, nothing rewritten at startup", g.seq === "203 202 301 201" && saves === 0 && JSON.stringify(await page.evaluate(() => window.plugin.pins.map(p => p.id))) === JSON.stringify(["203", "202", "301", "201"]), {seq: g.seq, saves});
  const U = await ui(page);
  await U.rename(P("202"), "seq");
  const st = await U.saved();
  const same = st.pins.map(({short, ...rest}) => rest);
  check("first change writes v2: same pins in the same order with every old field intact, plus the new name and groups: []", st.version === 2 && Array.isArray(st.groups) && st.groups.length === 0 &&
    JSON.stringify(same) === JSON.stringify(v1.pins) && st.pins[1].short === "seq", st);
  // fallback menu when BetterDiscord's menu API is missing
  await page.evaluate(() => { delete window.BdApi.ContextMenu.open; });
  await U.at(P("201"), "right");
  const fb = await page.evaluate(() => Array.from(document.querySelectorAll(".pc-menu .pc-menu-item, .pc-menu .pc-menu-head")).map(n => n.textContent.trim()));
  check("without BetterDiscord's menu API: our own menu with the same items (submenu inline)", fb.join() === "Open,Rename…,Group,New group…,Remove from group,Colour…,Unpin", fb);
  await page.keyboard.press("Escape"); await settle(page, 100);
  check("Esc closes our menu", !(await page.$(".pc-menu")));
  check("no page errors (v1 data)", errors.length === 0, errors.join("; "));
  await context.close();

  const odd = {version: 2, groups: [{id: "gA", name: "Alpha-very-long", color: "#AABBCC", collapsed: true}, {id: "gEmpty", name: "Empty", color: "#123456"}, {id: "bad id!", name: "x"}],
    pins: [{id: "201", type: 0, name: "general", guildId: "100", group: "gA", color: "red", short: "abcdefgh"}, {id: "202", type: 11, name: "api-retry", guildId: "100", group: "gMissing"}, {id: "203", type: 0, name: "cli-tools", guildId: "100"}]};
  ({context, page, errors} = await open(browser, {state: odd}));
  await settle(page, 400);
  g = await geom(page);
  const st2 = await page.evaluate(() => JSON.parse(JSON.stringify(window.__store.PinnedChannels.state)));
  check("odd v2 data: unknown group → ungrouped, empty group dropped, bad colour ignored, names clipped, order kept", g.seq === "202 203 g:Alpha-ve" && st2.groups.length === 1 && st2.groups[0].color === "#aabbcc" &&
    st2.pins.map(x => x.id).join() === "201,202,203" && !st2.pins[0].color && st2.pins[0].short === "abcde" && !st2.pins[1].group, {seq: g.seq, st2});
  check("no page errors (odd data)", errors.length === 0, errors.join("; "));
  await context.close();
}

// ---- bug-fix regressions (#9 DM names, #12 double start, #14 false "Could not open", #15 broken avatar) and idle/burst cost ----
// With src (another build) only the cost numbers are taken, as the "before" for the report.
async function costs(page, label) {
  // Build-independent work counters: computed-style reads (layout measuring), DOM mutations inside our root, updateStates calls.
  await page.evaluate(() => {
    const c = window.__cost = {gcs: 0, muts: 0, states: 0, layouts: 0};
    const real = window.getComputedStyle.bind(window);
    window.getComputedStyle = (...a) => { c.gcs++; return real(...a); };
    new MutationObserver(r => { c.muts += r.length; }).observe(document.querySelector(".pc-root"), {subtree: true, childList: true, attributes: true, characterData: true});
    const P = window.plugin, us = P.updateStates.bind(P), lay = P.layout.bind(P);
    P.updateStates = (...a) => { c.states++; return us(...a); };
    P.layout = (...a) => { c.layouts++; return lay(...a); };
  });
  const take = () => page.evaluate(() => { const c = Object.assign({}, window.__cost); for (const k in window.__cost) window.__cost[k] = 0; return c; });
  await page.waitForTimeout(600); await take();
  await page.waitForTimeout(5000);
  const idle = await take();
  // burst: ~1000 ReadStateStore events over 1 s in which nothing visible changes (5 per 5 ms)
  await page.evaluate(() => new Promise(done => { let n = 0; const t = setInterval(() => { window.fake.burst("ReadStateStore", 5); if ((n += 5) >= 1000) { clearInterval(t); done(); } }, 5); }));
  await page.waitForTimeout(200);
  const burst = await take();
  const per = (c, s) => ({gcsPerS: +(c.gcs / s).toFixed(1), mutsPerS: +(c.muts / s).toFixed(1), statesPerS: +(c.states / s).toFixed(1), layoutsPerS: +(c.layouts / s).toFixed(1)});
  const out = {idle: per(idle, 5), burst: Object.assign(per(burst, 1.2), {events: 1000})};
  results.push(["PASS", "cost (" + label + "): " + JSON.stringify(out)]);
  return out;
}

async function bugTests(browser, src) {
  const dm = {id: "301", guildId: null, type: 1, name: "Sam", parentName: "", guildName: "", recipients: ["u1"]};
  const ch = (id, name, type = 0) => ({id, guildId: "100", type, name, parentName: type === 11 ? "general" : "", guildName: "Acme Workspace", recipients: []});
  const state = {version: 2, groups: [], pins: [ch("203", "cli-tools"), ch("204", "web-ui"), dm, ch("403", "lost-thread", 11)]};
  if (src) {
    const {context, page} = await open(browser, {state, src});
    await costs(page, "before: " + path.basename(src));
    await context.close();
    return;
  }
  // #9: the DM's user is not in UserStore at startup; its saved name must survive, and UserStore changes must refresh it
  let {context, page, errors} = await open(browser, {state, lateUsers: ["u1"]});
  await settle(page, 400);
  const nameNow = () => page.evaluate(() => ({mem: window.plugin.byId("301").name, saved: ((window.__store.PinnedChannels.state || {}).pins || []).find(p => p.id === "301"),
    text: document.querySelector('.pc-bubble[data-pc-id="301"]').textContent, img: !!document.querySelector('.pc-bubble[data-pc-id="301"] img'), label: document.querySelector('.pc-bubble[data-pc-id="301"]').getAttribute("aria-label")}));
  let n = await nameNow();
  await page.waitForTimeout(1200); // past the 1 s save delay
  const savedEarly = await page.evaluate(() => ((window.__store.PinnedChannels.state || {}).pins || []).find(p => p.id === "301"));
  check("#9 DM whose user is not loaded yet keeps its saved name (not \"Direct message\") and shows its initials", n.mem === "Sam" && n.text.startsWith("S") && !n.img && (!savedEarly || savedEarly.name === "Sam"), {n, savedEarly});
  await page.evaluate(() => window.fake.userBack("u1"));
  await settle(page, 300);
  n = await nameNow();
  check("#9 when UserStore loads the user, the DM bubble shows the avatar at once (no channel event needed)", n.img && n.mem === "Sam", n);
  await page.evaluate(() => window.fake.renameUser("u1", "Sammy"));
  await settle(page, 300);
  n = await nameNow();
  await page.waitForTimeout(1200);
  const saved9 = await page.evaluate(() => window.__store.PinnedChannels.state.pins.find(p => p.id === "301").name);
  check("#9 a user's new display name reaches the pin (memory, label, saved) from a UserStore change alone", n.mem === "Sammy" && /Sammy/.test(n.label || "") && saved9 === "Sammy", {n, saved9});

  // #14: open a pin, switch elsewhere within 1.6 s: no "Could not open" toast; a pin that never opens still warns
  await page.evaluate(() => { window.__toasts.length = 0; window.plugin.open("203"); });
  await page.waitForTimeout(300);
  await page.evaluate(() => window.fake.select("204"));
  await page.waitForTimeout(1700);
  let toasts = await page.evaluate(() => window.__toasts.map(t => t.text));
  check("#14 opening a pin then switching away within 1.6 s gives no false \"Could not open\" toast", !toasts.some(t => /Could not open/.test(t)), toasts);
  await page.evaluate(() => { window.__toasts.length = 0; window.plugin.open("403"); });
  await page.waitForTimeout(1900);
  toasts = await page.evaluate(() => window.__toasts.map(t => t.text));
  check("#14 control: a pin that really does not open still warns once", toasts.filter(t => /Could not open/.test(t)).length === 1, toasts);

  // #15: the DM avatar fails to load: initials stay, the image is not requested again on later updates
  await page.evaluate(() => {
    window.__imgs = 0;
    new MutationObserver(rs => { for (const r of rs) for (const nd of r.addedNodes) if (nd.nodeName === "IMG") window.__imgs++; }).observe(document.querySelector(".pc-row"), {subtree: true, childList: true});
    window.fake.brokenAvatar("u1");
  });
  await page.waitForTimeout(400);
  for (let i = 0; i < 8; i++) { await page.evaluate(i => window.fake.unread("204", i % 2 === 0), i); await page.waitForTimeout(60); }
  await page.waitForTimeout(200);
  const f15 = await page.evaluate(() => ({imgs: window.__imgs, img: !!document.querySelector('.pc-bubble[data-pc-id="301"] img'), text: document.querySelector('.pc-bubble[data-pc-id="301"]').textContent}));
  check("#15 a failing avatar is tried once, then the bubble stays on initials through later updates", f15.imgs <= 1 && !f15.img && f15.text.startsWith("S"), f15);

  // #12: start() twice without stop() must not leave a second row, listeners or timers behind
  const base = await page.evaluate(() => ({roots: document.querySelectorAll(".pc-root").length, listeners: window.__listenerCount(), intervals: window.__activeIntervals.size}));
  await page.evaluate(() => window.plugin.start());
  await settle(page, 200);
  const twice = await page.evaluate(() => ({roots: document.querySelectorAll(".pc-root").length, listeners: window.__listenerCount(), intervals: window.__activeIntervals.size}));
  await page.evaluate(() => window.plugin.stop());
  await settle(page, 200);
  const after = await page.evaluate(() => ({roots: document.querySelectorAll(".pc-root").length, listeners: window.__listenerCount(), intervals: window.__activeIntervals.size, style: !!document.getElementById("bd-style-PinnedChannels"), patches: window.__patchCount()}));
  check("#12 a second start() replaces the first (one row, same listeners and timers); stop() then leaves nothing", twice.roots === 1 && twice.listeners === base.listeners && twice.intervals === base.intervals &&
    after.roots === 0 && after.listeners === 0 && after.intervals === 0 && !after.style && after.patches === 0, {base, twice, after});
  check("no page errors (bug fixes)", errors.length === 0, errors.join("; "));
  await context.close();

  // costs of this build, and that a real change inside a burst still shows
  ({context, page, errors} = await open(browser, {state}));
  await settle(page, 300);
  const c = await costs(page, "this build");
  check("idle: no layout measuring between header checks (computed-style reads under 20/s)", c.idle.gcsPerS < 20, c.idle);
  check("burst of 1000 store events with nothing visible changing: at most 12 state passes/s and no DOM writes", c.burst.statesPerS <= 12 && c.burst.mutsPerS === 0, c.burst);
  await page.evaluate(() => { window.fake.burst("ReadStateStore", 50); window.fake.unread("204", true); window.fake.burst("ReadStateStore", 50); });
  await settle(page, 250);
  const dot = await page.evaluate(() => document.querySelector('.pc-bubble[data-pc-id="204"]').classList.contains("pc-unread"));
  check("a real change inside a burst still shows within 250 ms", dot, dot);
  check("no page errors (costs)", errors.length === 0, errors.join("; "));
  await context.close();
}

// ---- before/after for the owner: the same rows rendered by another build (BEFORE=<plugin file>) and by this one ----
// Case A: two groups of three named pins (one open, one unread, one with mentions). Case B: ungrouped pins + a collapsed group.
async function ownerRows(page) {
  const crop = async name => {
    await page.waitForTimeout(450);
    const r = await page.evaluate(() => { const row = document.querySelector(".pc-row").getBoundingClientRect(), tb = document.querySelector('[class*="toolbar_"]').getBoundingClientRect();
      return {x: row.left - 28, y: row.top - 16, w: tb.left + 150 - row.left + 28, h: row.height + 32, rowW: row.width,
        parts: Array.from(document.querySelectorAll(".pc-row > .pc-bubble, .pc-row > .pc-chip, .pc-row .pc-cap")).filter(n => getComputedStyle(n).display !== "none").map(n => (n.className.split(" ")[0] + ":" + (n.textContent || "").slice(0, 8) + "=" + Math.round(n.getBoundingClientRect().width * 10) / 10))}; });
    if (process.env.DEBUGW) console.log(name, JSON.stringify(r.parts));
    const file = path.join(SHOTS, PREFIX + "-" + name + ".png");
    await page.screenshot({path: file, clip: {x: r.x, y: r.y, width: r.w, height: r.h}});
    return {file, rowW: r.rowW};
  };
  await page.evaluate(() => {
    for (const id of ["203", "204", "205", "206", "207", "208"]) window.menuAction("channel-context", {channel: window.fake.ch(id)});
    const P = window.plugin;
    [["203", "api"], ["204", "web"], ["205", "ops"], ["206", "team"], ["207", "dev"], ["208", "news"]].forEach(([id, n]) => P.rename("pin", id, n));
    const a = P.newGroupWith("203", "infra"); P.setGroup("204", a.id); P.setGroup("205", a.id); P.recolor("group", a.id, "#3fcf8e");
    const b = P.newGroupWith("206", "chat"); P.setGroup("207", b.id); P.setGroup("208", b.id); P.recolor("group", b.id, "#a78bfa");
    window.fake.select("207"); window.fake.unread("204", true); window.fake.mentions("205", 2); window.fake.unread("205", true);
  });
  await page.mouse.move(800, 700);
  const a = await crop("compare-a");
  await page.evaluate(() => {
    for (const id of ["201", "202"]) window.menuAction("channel-context", {channel: window.fake.ch(id)});
    window.menuAction("user-context", {user: {id: "u1"}});
    const P = window.plugin; P.rename("pin", "201", "gen");
    P.setCollapsed(P.groups[0].id, true);
    window.fake.select("201"); window.fake.unread("202", true);
  });
  const b = await crop("compare-b");
  return {a, b};
}

async function compare(browser) {
  const before = process.env.BEFORE;
  const sets = [];
  for (const [label, src] of [["before (v1.2)", before ? "file://" + path.resolve(before) : null], ["after (this build)", null]]) {
    if (label.startsWith("before") && !before) continue;
    const {context, page, errors} = await open(browser, {src, theme: "forest"});
    await page.waitForTimeout(300);
    const rows = await ownerRows(page);
    for (const k of ["a", "b"]) { const f = rows[k].file.replace(/\.png$/, "-" + (src ? "before" : "after") + ".png"); fs.renameSync(rows[k].file, f); rows[k].file = f; }
    sets.push({label, rows, errors});
    await context.close();
  }
  if (sets.length === 2) {
    check("same pins, two groups: the new row is no wider than before", sets[1].rows.a.rowW <= sets[0].rows.a.rowW + 0.5, {before: sets[0].rows.a.rowW, after: sets[1].rows.a.rowW});
    check("same pins, ungrouped + collapsed: no wider than before", sets[1].rows.b.rowW <= sets[0].rows.b.rowW + 0.5, {before: sets[0].rows.b.rowW, after: sets[1].rows.b.rowW});
  }
  for (const s of sets) check("no page errors (" + s.label + ")", s.errors.length === 0, s.errors.join("; "));
  // one image: labelled rows, before above after
  const ctx = await browser.newContext({viewport: {width: 1200, height: 600}, deviceScaleFactor: 1});
  const page = await ctx.newPage();
  const img = f => '<img src="file://' + f + '" style="display:block;width:' + 'auto;height:auto;max-width:1160px;border-radius:6px">';
  const html = '<body style="margin:0;padding:20px;background:#0d1110;font:600 14px Helvetica,Arial,sans-serif;color:#cfd6dc">' + sets.map(s =>
    '<div style="margin:0 0 6px">' + s.label + ' — two groups (one open, one unread, one with 2 mentions)</div>' + img(s.rows.a.file) +
    '<div style="margin:12px 0 6px">' + s.label + ' — ungrouped pins + a collapsed group</div>' + img(s.rows.b.file) + '<div style="height:22px"></div>').join("") + '</body>';
  const tmp = path.join(SHOTS, PREFIX + "-compare.html");
  fs.writeFileSync(tmp, html);
  await page.goto("file://" + tmp);
  await page.waitForTimeout(300);
  const out = path.join(SHOTS, PREFIX + "-before-after.png");
  const h = await page.evaluate(() => document.body.scrollHeight);
  await page.setViewportSize({width: 1200, height: h});
  await page.screenshot({path: out, fullPage: true});
  await ctx.close();
  fs.rmSync(tmp, {force: true});
  results.push(["PASS", "before/after image", out]);
}

async function demo(browser) {
  const dir = path.join(SHOTS, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const viewport = {width: 1280, height: 720};
  const {context, page} = await open(browser, {video: dir, viewport});
  const cdp = await context.newCDPSession(page);
  const frames = [];
  let n = 0;
  cdp.on("Page.screencastFrame", f => {
    const file = "f" + String(++n).padStart(5, "0") + ".jpg";
    fs.writeFileSync(path.join(dir, file), Buffer.from(f.data, "base64"));
    frames.push({file, ts: f.metadata.timestamp});
    cdp.send("Page.screencastFrameAck", {sessionId: f.sessionId}).catch(() => {});
  });
  await cdp.send("Page.startScreencast", {format: "jpeg", quality: 82, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1});
  const cap = s => page.evaluate(s => window.setCaption(s), s);
  const pause = ms => page.waitForTimeout(ms);
  const moveTo = async sel => { const b = await page.locator(sel).first().boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, {steps: 12}); return b; };
  const click = async (sel, button) => { await moveTo(sel); await page.mouse.down({button: button || "left"}); await pause(60); await page.mouse.up({button: button || "left"}); await pause(150); };
  const item = async label => { await click('.mock-menu button[data-label="' + label + '"]'); };
  const type = async text => { await page.keyboard.type(text, {delay: 110}); await pause(250); await page.keyboard.press("Enter"); await pause(500); };
  const chip = name => page.evaluate(n => { const c = Array.from(document.querySelectorAll(".pc-row .pc-chip")).find(x => x.querySelector(".pc-chip-name").textContent === n); return '.pc-row .pc-chip[data-pc-group="' + c.getAttribute("data-pc-group") + '"]'; }, name);
  const dragTo = async (sel, target, dx) => { const a = await moveTo(sel); const b = await page.locator(target).first().boundingBox(); await page.mouse.down();
    await page.mouse.move(b.x + (dx === undefined ? b.width / 2 : dx), a.y + a.height / 2, {steps: 28}); await pause(350); await page.mouse.up(); await pause(800); };
  await page.evaluate(() => { for (const id of ["201", "202", "203", "204"]) window.menuAction("channel-context", {channel: window.fake.ch(id)}); window.menuAction("user-context", {user: {id: "u1"}}); });
  await page.mouse.move(640, 400); await pause(700);
  await cap("Right-click a bubble → Rename…: a short name, up to 5 letters");
  await click(P("203"), "right"); await pause(500); await item("Rename…"); await type("infra");
  await click(P("204"), "right"); await item("Rename…"); await type("viz");
  await click(P("301"), "right"); await item("Rename…"); await type("Sami"); await pause(400);
  await cap("Group ▸ New group…: name it, it gets a colour");
  await click(P("203"), "right"); await pause(400); await item("New group…"); await type("Work");
  await click(P("204"), "right"); await pause(500); await item("Work"); await pause(600);
  await cap("Right-click the group chip → Colour…");
  await click(await chip("Work"), "right"); await item("Colour…"); await pause(500);
  await moveTo('.pc-colors .pc-swatch[data-color="#4f9dff"]'); await pause(250);
  await click('.pc-colors .pc-swatch[data-color="#a78bfa"]'); await pause(700);
  await cap("Click the chip to collapse it: mentions add up");
  await page.evaluate(() => { window.fake.mentions("203", 1); window.fake.mentions("204", 2); }); await pause(600);
  await click(await chip("Work")); await pause(1300);
  await click(await chip("Work")); await pause(900);
  await cap("Drag a pin onto a group to move it there");
  await dragTo(P("202"), await chip("Work")); await pause(500);
  await click(P("301"), "right"); await item("New group…"); await type("Chat"); await pause(300);
  await cap("Drag a chip to reorder whole groups");
  await dragTo(await chip("Chat"), await chip("Work"), 2); await pause(500);
  await cap("Ungrouped pins can have their own colour");
  await click(P("201"), "right"); await item("Colour…"); await pause(400); await click('.pc-colors .pc-swatch[data-color="#f472b6"]'); await pause(900);
  await cap(""); await page.mouse.move(640, 400, {steps: 8}); await pause(400);
  await cdp.send("Page.stopScreencast");
  await context.close();
  const out = path.join(SHOTS, PREFIX + "-demo.mp4");
  if (frames.length < 2) { results.push(["FAIL", "video: no screencast frames", String(frames.length)]); return; }
  // concat list with each frame's real on-screen time (the screencast only sends a frame when something changed)
  const lines = [];
  frames.forEach((f, i) => { lines.push("file '" + f.file + "'"); lines.push("duration " + Math.max(0.01, ((frames[i + 1] || {ts: f.ts + 0.4}).ts - f.ts)).toFixed(3)); });
  lines.push("file '" + frames[frames.length - 1].file + "'");
  fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
  const total = frames[frames.length - 1].ts - frames[0].ts + 0.4;
  require("child_process").execFileSync(process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out], {cwd: dir, stdio: "inherit"});
  fs.rmSync(dir, {recursive: true, force: true});
  results.push(["PASS", "video saved (" + total.toFixed(1) + " s, " + frames.length + " frames, " + Math.round(fs.statSync(out).size / 1024) + " KB)", out]);
}

async function main() {
  const video = process.argv.includes("--video");
  if (!video && !process.argv.includes("--compare") && !process.argv.includes("--bugs")) staticChecks();
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  try {
    if (process.argv.includes("--compare")) await compare(browser);
    else if (process.argv.includes("--bugs")) { if (process.env.BEFORE) await bugTests(browser, process.env.BEFORE); await bugTests(browser); }
    else if (video) await demo(browser); else { await tests(browser); await featureTests(browser); await migrationTests(browser); await bugTests(browser); }
  } finally { await browser.close(); }
  for (const r of results) console.log(r.filter(Boolean).join("  "));
  const fails = results.filter(r => r[0] === "FAIL").length;
  console.log(results.length + " checks, " + (fails ? fails + " FAILED" : "all passed"));
  process.exitCode = fails ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
