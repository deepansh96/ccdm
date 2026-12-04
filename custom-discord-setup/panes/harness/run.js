// Headless regression checks for ChannelPanes (plain browser, a stand-in Discord layout and stores). Each scenario
// runs on the current file (must pass) and on the committed one (shows whether the bug was there before the fix).
// Usage: PW=<playwright-core> CHROME=<headless shell> node panes/harness/run.js
const path = require("path"), fs = require("fs");
const {execFileSync} = require("child_process");
const {chromium} = require(process.env.PW || "playwright-core");
const PANES = path.resolve(__dirname, "..");
const PAGE = "file://" + path.join(__dirname, "harness.html");
const NOW = fs.readFileSync(path.join(PANES, "ChannelPanes.plugin.js"), "utf8");
let OLD = null;
try {
  const prefix = execFileSync("git", ["-C", PANES, "rev-parse", "--show-prefix"], {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim();
  OLD = execFileSync("git", ["-C", PANES, "show", "HEAD:" + prefix + "ChannelPanes.plugin.js"], {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]});
} catch (error) { /* no git or untracked: current file only */ }
if (OLD === NOW) OLD = null;
const CH = id => ({id, type: 0, name: "ch" + id, guild_id: null});
const CHANNELS = {"111": CH("111"), "222": CH("222"), "333": CH("333"), "444": CH("444")};
const MOD = process.platform === "darwin" ? "metaKey" : "ctrlKey";

async function open(browser, src, opts = {}) {
  const context = await browser.newContext({viewport: opts.viewport || {width: 1600, height: 900}});
  await context.addInitScript(cp => { window.__CP = cp; }, {src, store: opts.store || {}, channels: opts.channels || CHANNELS, boot: opts.boot === undefined ? true : opts.boot});
  const pg = await context.newPage();
  const errors = [];
  pg.on("pageerror", e => errors.push(String(e)));
  await pg.goto(PAGE);
  await pg.waitForTimeout(100);
  return {context, page: pg, errors};
}

// Each returns [ok, detail]. "ok" means the behaviour is right.
const SCENARIOS = [
  ["#1 closing / evicting a pane saves what was typed in the last 400 ms", async pg => pg.evaluate(() => {
    const p = window.plugin;
    const a = p.open("111"), b = p.open("222"), c = p.open("333");
    for (const pane of [a, b, c]) window.fakeBox(pane, "");
    p.syncDrafts();                                    // first look at every box
    window.setBox(a, "typed just now"); p.close("111");
    window.setBox(b, "evicted text"); b.focusedAt = 0; c.focusedAt = 5; p.open("444"); // 444 replaces 222 (least recently focused)
    window.setBox(c, "close all"); p.closeAll();
    const d = window.__drafts;
    return [d["111"] === "typed just now" && d["222"] === "evicted text" && d["333"] === "close all", JSON.stringify(d)];
  })],
  ["#2 text typed before the first draft check is saved; a fresh box being filled is not cleared; a draft cleared early is cleared", async pg => pg.evaluate(() => {
    const p = window.plugin, out = {};
    const a = p.open("111"); window.fakeBox(a, "hello");          // typed before the first sync, nothing saved yet
    p.syncDrafts(); p.syncDrafts();
    out.typedEarly = window.__drafts["111"] || null;
    window.__drafts["222"] = "old draft";
    const b = p.open("222"); window.fakeBox(b, "");               // Discord has not filled the box yet
    p.syncDrafts();
    out.whileFilling = window.__drafts["222"] || null;
    window.setBox(b, "old draft"); p.syncDrafts();                // Discord filled it
    out.calls222 = window.__draftCalls.filter(c => c[1] === "222").length;
    window.__drafts["333"] = "stale";
    const c = p.open("333"); window.fakeBox(c, "");               // the user cleared it before the first sync
    p.syncDrafts();
    if (c.boxSince) c.boxSince -= 5000;                          // grace time over
    p.syncDrafts();
    out.clearedEarly = window.__drafts["333"] === undefined;
    return [out.typedEarly === "hello" && out.whileFilling === "old draft" && out.calls222 === 0 && out.clearedEarly, JSON.stringify(out)];
  })],
  ["#5 saved panes whose channel is not loaded stay saved (never dropped on a timeout) and open when the store has them", async pg => pg.evaluate(async () => {
    const p = window.plugin;
    for (let i = 0; i < 30; i++) p.poll();                       // ~21 s of polls
    const kept = JSON.stringify(window.__store.ChannelPanes.state);
    window.__channels["999"] = {id: "999", type: 11, name: "archived thread", guild_id: null};
    window.emitChannels();
    const after = {panes: p.panes.map(x => x.id), pending: p.pending.length, saved: window.__store.ChannelPanes.state};
    return [kept === JSON.stringify({panes: [{id: "111", width: 400}, {id: "999", width: 350}]}) && JSON.stringify(after.panes) === '["111","999"]' && after.pending === 0 && after.saved.panes[1].width === 350, kept + " → " + JSON.stringify(after)];
  }), {store: {ChannelPanes: {state: {panes: [{id: "111", width: 400}, {id: "999", width: 350}]}}}}],
  ["#6 while PromptPad's overlay is open: Cmd+\\ does not toggle the sidebar, file drags are left alone", async pg => pg.evaluate(mod => {
    const p = window.plugin;
    const pane = p.open("111"); p.layout();
    const o = document.createElement("div"); o.className = "pp-overlay pp-open"; document.body.appendChild(o);
    const before = document.documentElement.hasAttribute("data-cv-nosidebar");
    window.dispatchEvent(new KeyboardEvent("keydown", {code: "Backslash", key: "\\", [mod]: true, bubbles: true, cancelable: true}));
    const r = pane.el.getBoundingClientRect(), x = r.left + 50, y = r.top + 200;
    let reached = 0; const spy = () => reached++; document.addEventListener("dragover", spy);
    const dt = new DataTransfer(); dt.items.add(new File(["x"], "a.png", {type: "image/png"}));
    o.dispatchEvent(new DragEvent("dragover", {bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt}));
    document.removeEventListener("dragover", spy);
    o.remove();
    const out = {sidebarSame: document.documentElement.hasAttribute("data-cv-nosidebar") === before, ui: window.__store.ChannelPanes && window.__store.ChannelPanes.ui, mark: document.documentElement.hasAttribute("data-cp-drop"), reached};
    return [out.sidebarSame && !out.ui && !out.mark && reached === 1, JSON.stringify(out)];
  }, MOD)],
  ["#7 a file dropped on a modal covering a pane goes to the modal, not the pane; Discord's own drop overlay does not count", async pg => pg.evaluate(() => {
    const p = window.plugin;
    const pane = p.open("111"); p.layout();
    const r = pane.el.getBoundingClientRect();
    const drop = (x, y) => { const dt = new DataTransfer(); dt.items.add(new File(["x"], "a.png", {type: "image/png"})); const target = document.elementFromPoint(x, y) || document.body; target.dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt})); return window.__uploads.length; };
    const modal = document.createElement("div"); modal.className = "modal_x1"; document.body.appendChild(modal);
    const m = modal.getBoundingClientRect();
    const onModal = drop(Math.max(r.left, m.left) + 20, m.top + 20);
    modal.remove();
    const area = document.createElement("div"); area.className = "uploadArea_u1"; document.body.appendChild(area);
    const onPane = drop(r.left + 40, r.top + 300);
    area.remove();
    return [onModal === 0 && onPane === 1 && window.__uploads[0].channelId === "111", JSON.stringify({onModal, onPane})];
  })],
  ["#12 start() twice then stop(): nothing left behind (one root while running; no root, toggle, styles or Cmd+\\ after)", async pg => pg.evaluate(mod => {
    const p = window.plugin;
    p.start();
    const running = {roots: document.querySelectorAll(".cp-root").length, toggles: document.querySelectorAll(".cp-sidebar-toggle").length};
    p.stop();
    window.dispatchEvent(new KeyboardEvent("keydown", {code: "Backslash", key: "\\", [mod]: true, bubbles: true, cancelable: true}));
    const left = {roots: document.querySelectorAll(".cp-root").length, toggles: document.querySelectorAll(".cp-sidebar-toggle").length, styles: document.querySelectorAll('style[id^="bd-style-ChannelPanes"]').length,
      toggledAfterStop: document.documentElement.hasAttribute("data-cv-nosidebar"), saved: !!(window.__store.ChannelPanes && window.__store.ChannelPanes.ui)};
    return [running.roots === 1 && running.toggles === 1 && left.roots === 0 && left.toggles === 0 && left.styles === 0 && !left.toggledAfterStop && !left.saved, JSON.stringify({running, left})];
  }, MOD)],
  ["#13 a pane stuck on 'failed to render' does not stop typing priority going to the focused pane", async pg => {
    await pg.evaluate(() => {
      const p = window.plugin;
      const a = p.open("111"), b = p.open("222");
      const main = document.createElement("main"); main.className = "chatContent_pane"; a.body.appendChild(main); window.fakeChat(main, "paneA");
      b.body.innerHTML = '<div class="cp-fail">This pane failed to render</div>'; b.error = "boom";
      window.__bumps = [];
      p.givePriority(a);
    });
    await pg.waitForTimeout(700);
    const bumps = await pg.evaluate(() => window.__bumps.slice());
    return [bumps.includes("paneA"), JSON.stringify(bumps)];
  }],
  ["#16 a page that will not shrink: the last-resort rule fits it exactly beside the panes (no overlap); reset once panes close", async pg => {
    await pg.evaluate(() => document.body.classList.add("wide-min"));
    const r = await pg.evaluate(() => {
      const p = window.plugin; p.open("111"); p.layout();
      const page = document.querySelector(".page_p1").getBoundingClientRect(), root = document.querySelector(".cp-root").getBoundingClientRect();
      const mode = p.shrinkMode; p.closeAll(); p.layout();
      return {mode, pageRight: Math.round(page.right), rootLeft: Math.round(root.left), after: p.shrinkMode};
    });
    return [r.mode === 2 && Math.abs(r.pageRight - r.rootLeft) <= 1 && r.after === 0, JSON.stringify(r)];
  }],
  ["#17 the jump button finds Discord's router even if it was not loaded at the first try", async pg => pg.evaluate(() => {
    const p = window.plugin;
    const first = p.jump("111");
    window.__routerLoaded = true;
    const second = p.jump("111");
    return [first === false && second === true && window.__nav === "/channels/@me/111", JSON.stringify({first, second, nav: window.__nav})];
  })],
  ["S3 ChannelPanes no longer shrinks the Health / Usage circles (each panel sizes its own in the title bar)", async (pg, src) => [!/scale\(0\.75\)/.test(src), ""]],
  ["hygiene: the 700 ms poll does nothing while the window is hidden", async pg => pg.evaluate(() => {
    const p = window.plugin; p.open("111");
    let calls = 0; const orig = p.syncDrafts.bind(p); p.syncDrafts = () => { calls++; orig(); };
    Object.defineProperty(document, "hidden", {configurable: true, get: () => true});
    p.poll(); p.poll();
    const hidden = calls;
    Object.defineProperty(document, "hidden", {configurable: true, get: () => false});
    p.poll();
    return [hidden === 0 && calls === 1, JSON.stringify({hidden, visible: calls - hidden})];
  })],
];

async function main() {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  const rows = [];
  try {
    for (const [name, fn, opts] of SCENARIOS) {
      const res = {};
      for (const [key, src] of [["now", NOW], ["old", OLD]]) {
        if (!src) continue;
        const {context, page, errors} = await open(browser, src, opts);
        try { const [ok, detail] = await fn(page, src); res[key] = {ok: ok && (key === "old" || errors.length === 0), detail: detail + (errors.length ? " | errors: " + errors.join("; ") : "")}; }
        catch (e) { res[key] = {ok: false, detail: String(e).split("\n")[0]}; }
        await context.close();
      }
      rows.push([name, res]);
    }
  } finally { await browser.close(); }
  let fails = 0;
  for (const [name, res] of rows) {
    if (!res.now.ok) fails++;
    console.log((res.now.ok ? "PASS" : "FAIL") + "  " + name + (res.old ? "   [committed version: " + (res.old.ok ? "fine" : "bug reproduced") + "]" : "") + (res.now.ok ? "" : "\n      " + res.now.detail.slice(0, 600)) + (process.env.SHOW_OLD && res.old ? "\n      old: " + res.old.detail.slice(0, 400) : ""));
  }
  console.log(rows.length + " checks, " + (fails ? fails + " FAILED" : "all passed"));
  process.exitCode = fails ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
