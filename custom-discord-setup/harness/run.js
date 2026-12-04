// Headless test run for UsagePanel. Usage:
//   PW=<path to playwright-core> CHROME=<headless shell binary> node harness/run.js [--video | --video-report]
const path = require("path"), fs = require("fs");
const {execFileSync} = require("child_process");
const {chromium} = require(process.env.PW || "playwright-core");
const DEV = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOT_DIR || path.join(DEV, "shots");
const PREFIX = process.env.SHOT_PREFIX || "ux-";
const PLUGIN = process.env.PLUGIN || "";   // e.g. UsagePanel.v1.1-ux.plugin.js (default: UsagePanel.plugin.js)
const PAGE = "file://" + path.join(__dirname, "harness.html") + (PLUGIN ? "?plugin=" + encodeURIComponent(PLUGIN) : "");
const DATA_PATH = "/BD/usage-panel/usage.json";
const sample = JSON.parse(fs.readFileSync(path.join(DEV, "usage.sample.json"), "utf8"));
const T = iso => Date.parse(iso);
const GEN = T(sample.generated_at);           // 12:00Z
const NOW = GEN + 7 * 60000;                  // 7 min after generation
const clone = o => JSON.parse(JSON.stringify(o));

// ---- data variants ----
const variants = {};
variants.sample = clone(sample);
variants.extra = clone(sample);              // + a card with no history and a long name
variants.extra.cards.splice(13, 0, {provider: "codex", account: "codex-pro", window: "5-hour (Some Very Long Experimental Model Name)", available: true,
  used_percent: 12, resets_at: "1970-01-01T00:00:00Z", reason: null, credits_balance: null, history: []});
variants.allfine = clone(sample);
for (const c of variants.allfine.cards) if (typeof c.used_percent === "number") { c.used_percent = Math.min(c.used_percent, 40); c.history = c.history.map(v => Math.min(v, 40)); }
variants.allmaxed = clone(sample);
for (const c of variants.allmaxed.cards) if (typeof c.used_percent === "number") { c.used_percent = 100; if (T(c.resets_at) < 86400000) c.resets_at = "2026-10-15T15:00:00Z"; }
variants.limited = clone(variants.allfine);   // nothing blocked, one account near a limit
variants.limited.cards.find(c => c.account === "claude-team").used_percent = 86;
variants.stale = clone(sample);
variants.stale.generated_at = new Date(GEN - 50 * 60000).toISOString();
for (const [name, v] of Object.entries(variants)) fs.writeFileSync(path.join(__dirname, "data", name + ".json"), JSON.stringify(v));
fs.writeFileSync(path.join(__dirname, "data", "malformed.json"), '{"generated_at": "2026-10-15T12:00:00Z", "cards": [ {"provider":');

const results = [];
const check = (name, ok, extra) => { results.push([ok ? "PASS" : "FAIL", name, extra || ""]); };

async function open(browser, opts = {}) {
  const context = await browser.newContext({viewport: opts.viewport || {width: 1600, height: 900}, deviceScaleFactor: opts.video ? 1 : Number(process.env.DSF || 1),
    locale: "en-US", timezoneId: "UTC", reducedMotion: opts.reducedMotion || "no-preference", recordVideo: opts.video ? {dir: opts.video, size: opts.viewport || {width: 1280, height: 800}} : undefined});
  const files = {};
  if (opts.text !== undefined) files[DATA_PATH] = opts.text;
  else if (opts.data) files[DATA_PATH] = JSON.stringify(opts.data);
  await context.addInitScript(up => { window.__UP = up; }, {files, now: opts.now || NOW, state: opts.state || null, cursor: !!(opts.video || opts.cursor),
    header: opts.header !== false, invite: opts.invite !== false});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(PAGE);
  await page.waitForSelector(".up-root .up-header, .up-root .up-orb");
  return {context, page, errors};
}

async function shot(page, name, pad = 12) {
  await page.waitForTimeout(250); // let one-shot transitions (under 200 ms) finish
  const boxes = [await page.locator(".up-root").boundingBox()];
  if (await page.evaluate(() => { const c = document.querySelector(".up-card"); return !!c && getComputedStyle(c).visibility === "visible"; }))
    boxes.push(await page.locator(".up-card").boundingBox()); // include an open hover card
  const vp = page.viewportSize();
  const x = Math.max(0, Math.min(...boxes.map(b => b.x)) - pad), y = Math.max(0, Math.min(...boxes.map(b => b.y)) - pad);
  const x1 = Math.min(vp.width, Math.max(...boxes.map(b => b.x + b.width)) + pad), y1 = Math.min(vp.height, Math.max(...boxes.map(b => b.y + b.height)) + pad);
  await page.screenshot({path: path.join(SHOTS, PREFIX + name + ".png"), clip: {x, y, width: x1 - x, height: y1 - y}});
}
const text = page => page.locator(".up-root").innerText();
const rootBox = page => page.locator(".up-root").boundingBox();
const centre = b => ({x: b.x + b.width / 2, y: b.y + b.height / 2});
const near = (a, b, tol = 2) => Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol;
const collapsed = page => page.evaluate(() => document.querySelector(".up-root").classList.contains("up-collapsed"));
// Hovers the circle and returns the hover card's visible text (empty while the card is hidden).
async function cardText(page) {
  const o = await page.locator(".up-orb").boundingBox();
  await page.mouse.move(o.x + o.width / 2, o.y + o.height / 2);
  await page.waitForTimeout(200);
  return page.locator(".up-card").innerText();
}
const orbInfo = page => page.evaluate(() => {
  const o = document.querySelector(".up-orb"), b = o.querySelector(".up-orb-badge"), cs = getComputedStyle(o);
  return {state: o.getAttribute("data-state"), ring: cs.borderTopColor, glow: cs.boxShadow, badge: b ? b.className.replace(/.*up-orb-badge-/, "") : null,
    label: o.getAttribute("aria-label"), mute: !!o.querySelector(".up-orb-mute")};
});
const RING = {green: "63, 207, 142", amber: "243, 178, 62", red: "242, 86, 92", grey: "130, 141, 152"};
// Dock in the fake server header (harness.html): Invite button at x 336, header y 33 h 49 -> circle at 296, 42 (32 px).
const DOCK = {x: 296, y: 42};
const settle = page => page.waitForTimeout(250); // one-shot scale/fade (140 ms)

async function main() {
  const video = process.argv.includes("--video");
  const videoReport = process.argv.includes("--video-report");
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  try {
    if (videoReport) await reportDemo(browser);
    else if (!video) await tests(browser);
    else await demo(browser);
  } finally { await browser.close(); }
  for (const r of results) console.log(r.join("  "));
  const fails = results.filter(r => r[0] === "FAIL").length;
  console.log(fails ? fails + " FAILED" : "all passed");
  process.exitCode = fails ? 1 : 0;
}

async function tests(browser) {
  // 1. default (status view)
  let {context, page, errors} = await open(browser, {data: variants.sample});
  let t = await text(page);
  // codex-pro has a full weekly limit but credits left, so it counts as Limited ("on credits"), not Blocked.
  check("status view: chips", /3 ready/.test(t) && /2 limited/.test(t) && /2 blocked/.test(t), t.split("\n").slice(0, 4).join(" | "));
  const order = await page.locator(".up-srow .up-name").allInnerTexts();
  check("blocked sorted by return time", order.slice(-2).join(",") === "claude-work-2,claude-work" && order.indexOf("codex-pro") < order.indexOf("claude-work-2"), order.join(","));
  check("no-data section folded by default", !(await page.locator(".up-srow .up-name", {hasText: "codex-alt"}).count()) && /No data/i.test(t));
  check("no page errors", errors.length === 0, errors.join("; "));
  await shot(page, "status-default");
  // expand a status row (agy-secondary) and check short labels
  await page.locator(".up-srow", {hasText: "agy-secondary"}).click();
  const labels = await page.locator(".up-account-s .up-window").allInnerTexts();
  check("short labels", labels.join(",") === "5h Gemini,7d Gemini,5h Claude/GPT,7d Claude/GPT", labels.join(","));
  const tip1970 = await page.locator(".up-account-s .up-row").nth(2).getAttribute("title");
  check("1970 reset -> not started tooltip", /not started/i.test(tip1970), tip1970.replace(/\n/g, " / "));
  const resetTxt = await page.locator(".up-account-s .up-row").nth(2).locator(".up-reset").innerText();
  check("1970 reset shows dash", resetTxt === "–", resetTxt);
  const tipRow = await page.locator(".up-account-s .up-row").nth(0).getAttribute("title");
  check("row tooltip has absolute reset time", /Resets \w{3}, (?:15 Oct|Oct 15)/.test(tipRow) || /Resets .*(?:15 Oct|Oct 15)/.test(tipRow), tipRow.replace(/\n/g, " / "));
  const sparkTip = await page.locator(".up-account-s .up-spark title").first().textContent();
  check("spark tooltip explains trend", /last 24 h/.test(sparkTip), sparkTip.replace(/\n/g, " / "));
  await shot(page, "status-expanded-row");
  // morph: scroll position + node identity survive a refresh
  await page.evaluate(() => { window.__hdr = document.querySelector(".up-srow"); });
  await page.evaluate(() => window.plugin.refresh());
  check("re-render keeps DOM nodes", await page.evaluate(() => window.__hdr === document.querySelector(".up-srow")));
  // 2. accounts view
  await page.locator(".up-seg-btn", {hasText: "By account"}).click();
  t = await text(page);
  check("accounts view shows providers", /CLAUDE/.test(t) && /CODEX/.test(t) && /ANTIGRAVITY/.test(t));
  check("accounts view: blocked back time on account line", /claude-work\s+back 1h 13m/.test(t), "");
  check("view saved", await page.evaluate(() => window.__store.UsagePanel.state.view === "accounts"));
  await shot(page, "accounts-view");
  // scroll body, re-render, scroll kept
  await page.setViewportSize({width: 1600, height: 560});
  await page.evaluate(() => window.plugin.place());
  const scrolled = await page.evaluate(() => { const b = document.querySelector(".up-body"); b.scrollTop = 120; window.plugin.refresh(); return b.scrollTop; });
  check("scroll position survives refresh", scrolled === 120, String(scrolled));
  await page.setViewportSize({width: 1600, height: 900});
  // fold an account in accounts view
  await page.locator(".up-account-name", {hasText: "claude-team"}).click();
  t = await text(page);
  check("folded account shows max %", /claude-team\s+max 8%/.test(t));
  await shot(page, "accounts-folded");
  // keyboard: Tab to a fold row, Enter toggles
  await page.locator(".up-account-name", {hasText: "claude-team"}).focus();
  await page.keyboard.press("Enter");
  check("Enter unfolds account", (await page.locator(".up-account-name", {hasText: "claude-team"}).getAttribute("aria-expanded")) === "true");
  // Escape collapses into the circle docked in the server header
  const panelBefore = await rootBox(page);
  await page.keyboard.press("Escape");
  check("Escape collapses", await collapsed(page));
  check("Escape moves focus to the circle", await page.evaluate(() => document.activeElement === document.querySelector(".up-orb")));
  t = await cardText(page);
  check("collapsed card shows ready names + back times", /Ready\s*claude-main, claude-team, agy-primary/i.test(t) && /claude-work-2\s*in 3m/.test(t) && /3 ready/.test(t), t.replace(/\n/g, " | "));
  await shot(page, "collapsed");
  const cb = await rootBox(page);
  check("collapsed circle docks in the server header", near(cb, DOCK, 1) && Math.abs(cb.width - 32) <= 0.5, JSON.stringify(cb));
  await page.locator(".up-orb").click(); await settle(page);
  const pa = await rootBox(page);
  check("clicking the circle expands at the panel's own position and size", !(await collapsed(page)) && near(pa, panelBefore, 1) && Math.abs(pa.width - panelBefore.width) <= 1, JSON.stringify({panelBefore, pa}));
  // 3. drag + clamp
  const hb = await page.locator(".up-header").boundingBox();
  await page.mouse.move(hb.x + 40, hb.y + 10);
  await page.mouse.down();
  await page.mouse.move(hb.x - 600, hb.y + 300, {steps: 6});
  await page.mouse.move(-400, 2000, {steps: 6});   // try to drag far off-screen
  await page.mouse.up();
  let b = await rootBox(page);
  check("drag clamps inside window", b.x >= 8 && b.y >= 8 && b.y + b.height <= 900 - 8 + 1, JSON.stringify(b));
  await page.mouse.move(b.x + 40, b.y + 10); await page.mouse.down();
  await page.mouse.move(1500, 120, {steps: 8}); await page.mouse.up();
  b = await rootBox(page);
  const st = await page.evaluate(() => window.__store.UsagePanel.state);
  check("drag near right edge anchors to right (clamped)", st.right === 8 && st.x === null, JSON.stringify(st));
  await page.setViewportSize({width: 1000, height: 600});
  await page.waitForTimeout(100);
  const b2 = await rootBox(page);
  check("window shrink: panel re-clamped and right-anchored", b2.x + b2.width <= 1000 - 8 + 1 && b2.y + b2.height <= 600 - 8 + 1 && Math.abs((1000 - b2.x - b2.width) - (1600 - b.x - b.width)) <= 1,
    JSON.stringify({before: b, after: b2}));
  await shot(page, "after-resize-window");
  // 4. resize grip
  await page.setViewportSize({width: 1600, height: 900}); await page.waitForTimeout(100);
  const g = await page.locator(".up-grip").boundingBox();
  const before = await rootBox(page);
  await page.mouse.move(g.x + 7, g.y + 7); await page.mouse.down();
  await page.mouse.move(g.x + 7 + 90, g.y + 7 - 250, {steps: 6}); await page.mouse.up();
  const after = await rootBox(page);
  check("grip resizes width and height", after.width > before.width + 80 && after.height < before.height - 200, JSON.stringify({before, after}));
  await shot(page, "resized-panel");
  await page.locator(".up-grip").dblclick();
  const reset = await rootBox(page);
  check("double-click grip resets size", Math.abs(reset.width - 330) <= 1, JSON.stringify(reset));
  // persistence: reopen with saved state
  const saved = await page.evaluate(() => window.__store.UsagePanel.state);
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.sample, state: saved}));
  check("state restored from BdApi.Data", (await page.locator(".up-seg-btn.up-on").innerText()) === "By account");
  await context.close();

  // 5. v1 state migration (closed -> folds)
  ({context, page, errors} = await open(browser, {data: variants.sample, state: {x: 100, y: 100, collapsed: false, closed: {"claude-main": true}}}));
  await page.locator(".up-seg-btn", {hasText: "By account"}).click();
  check("v1 folded accounts migrated", (await page.locator(".up-account-name", {hasText: "claude-main"}).getAttribute("aria-expanded")) === "false");
  await context.close();

  // 6. reset passed -> 'just reset'
  ({context, page, errors} = await open(browser, {data: variants.sample, now: GEN + 15 * 60000}));
  t = await text(page);
  check("reset passed: claude-work-2 no longer blocked", /1 blocked/.test(t) && /claude-work-2\s*5h just reset/.test(t), "");
  await page.locator(".up-srow", {hasText: "claude-work-2"}).click();
  await shot(page, "reset-passed");
  await context.close();

  // 7. stale
  ({context, page, errors} = await open(browser, {data: variants.stale}));
  t = await text(page);
  check("stale chip + banner", /stale/.test(t) && /Data is 57 min old/.test(t), t.split("\n").slice(0, 6).join(" | "));
  await shot(page, "stale");
  await page.locator(".up-toggle").click();
  let oi = await orbInfo(page);
  check("stale circle: grey ring, clock badge, age in label", oi.state === "stale" && oi.ring.includes(RING.grey) && oi.badge === "stale" && /Data is 57 min old/.test(oi.label), JSON.stringify(oi));
  t = await cardText(page);
  check("stale card says how old", /Data is 57 min old/.test(t), t.replace(/\n/g, " | "));
  await shot(page, "stale-collapsed");
  await context.close();

  // 8. missing file, then file appears
  ({context, page, errors} = await open(browser, {}));
  t = await text(page);
  check("missing file: empty state with path", /Waiting for usage.json/.test(t) && /\/BD\/usage-panel\/usage.json/.test(t));
  check("missing file: no errors", errors.length === 0, errors.join("; "));
  await shot(page, "missing-file");
  await page.locator(".up-toggle").click();
  oi = await orbInfo(page);
  check("missing file circle: grey ring, ring badge, label says no data", oi.state === "none" && oi.ring.includes(RING.grey) && oi.badge === "grey" && /^Usage: no data yet\. Expand panel$/.test(oi.label), JSON.stringify(oi));
  check("missing file card: waiting message", /Waiting for usage\.json/.test(await cardText(page)));
  await page.locator(".up-orb").click();
  await page.evaluate(d => { window.__UP.files["/BD/usage-panel/usage.json"] = d; window.plugin.refresh(); }, JSON.stringify(variants.sample));
  check("file appears -> data shown", /2 blocked/.test(await text(page)));
  // file disappears after good data -> keep last good + banner
  await page.evaluate(() => { delete window.__UP.files["/BD/usage-panel/usage.json"]; window.plugin.refresh(); });
  t = await text(page);
  check("file vanishes -> last good data + banner", /could not be read/.test(t) && /2 blocked/.test(t));
  await shot(page, "file-vanished");
  // malformed after good
  await page.evaluate(d => { window.__UP.files["/BD/usage-panel/usage.json"] = d; window.plugin.refresh(); }, fs.readFileSync(path.join(__dirname, "data", "malformed.json"), "utf8"));
  check("malformed after good -> banner", /not valid JSON; showing the last good/.test(await text(page)));
  await context.close();

  // 9. malformed from the start
  ({context, page, errors} = await open(browser, {text: fs.readFileSync(path.join(__dirname, "data", "malformed.json"), "utf8")}));
  t = await text(page);
  check("malformed: message, no crash", /not valid JSON/.test(t) && errors.length === 0, errors.join("; "));
  await shot(page, "malformed");
  await context.close();

  // 10. extra card (no history, long name, 1970)
  ({context, page, errors} = await open(browser, {data: variants.extra, state: {view: "accounts"}}));
  const longRow = page.locator(".up-row", {hasText: "5h Some Very Long"});
  check("no-history card renders", await longRow.count() === 1 && errors.length === 0, errors.join("; "));
  check("no-history spark tooltip", /No usage history/.test(await longRow.locator(".up-spark title").textContent()));
  await page.locator(".up-body").evaluate(b => { b.scrollTop = 220; });
  await shot(page, "no-history-long-name");
  await context.close();

  // 11. all fine / all maxed
  ({context, page, errors} = await open(browser, {data: variants.allfine}));
  t = await text(page);
  check("all fine: only ready", /7 ready/.test(t) && !/blocked/.test(t), t.split("\n").slice(0, 3).join(" | "));
  await shot(page, "all-fine");
  await page.locator(".up-toggle").click();
  oi = await orbInfo(page);
  check("all fine circle: green ring + glow, no badge", oi.state === "ready" && oi.ring.includes(RING.green) && oi.glow.includes(RING.green) && oi.badge === null && /^Usage: 7 ready\. Expand panel$/.test(oi.label), JSON.stringify(oi));
  await shot(page, "all-fine-collapsed");
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.allmaxed}));
  t = await text(page);
  check("all maxed: 6 blocked, credits account limited", /6 blocked/.test(t) && /1 limited/.test(t), t.split("\n").slice(0, 3).join(" | "));
  await shot(page, "all-maxed");
  await page.locator(".up-toggle").click();
  oi = await orbInfo(page);
  check("all maxed circle: red ring, square badge", oi.state === "blocked" && oi.ring.includes(RING.red) && oi.badge === "red" && /^Usage: 1 limited, 6 blocked\. Expand panel$/.test(oi.label), JSON.stringify(oi));
  t = await cardText(page);
  check("all maxed collapsed: none ready + more", /none right now/.test(t) && /\+2 more blocked/.test(t), t.replace(/\n/g, " | "));
  await shot(page, "all-maxed-collapsed");
  await context.close();

  // 12. small window: panel taller than window scrolls inside
  ({context, page, errors} = await open(browser, {data: variants.sample, state: {view: "accounts"}, viewport: {width: 900, height: 420}}));
  b = await rootBox(page);
  const sc = await page.evaluate(() => { const x = document.querySelector(".up-body"); return x.scrollHeight > x.clientHeight; });
  check("short window: panel fits and body scrolls", b.y >= 8 && b.y + b.height <= 420 - 8 + 1 && sc, JSON.stringify(b));
  await context.close();

  // 13. the collapsed circle
  await circleTests(browser);

  // 14. usage report extras (resets pills, report-only accounts, stale report, unknown line)
  await reportTests(browser);

  // 14b. attached dock mode
  await dockTests(browser);

  // 15. stop() cleans up
  ({context, page, errors} = await open(browser, {data: variants.sample}));
  const left = await page.evaluate(() => { window.plugin.stop(); return document.querySelectorAll(".up-root, #bd-style-UsagePanel").length; });
  check("stop() removes panel and style", left === 0);
  // #12: start() twice → one panel; stop() → nothing left
  const twice = await page.evaluate(() => { window.plugin.start(); window.plugin.start(); const n = document.querySelectorAll(".up-root").length; window.plugin.stop(); return {n, left: document.querySelectorAll(".up-root, #bd-style-UsagePanel").length, observer: !!window.plugin.barObserver}; });
  check("#12 start() twice: one panel; stop(): nothing left (panel, style, sidebar observer)", twice.n === 1 && twice.left === 0 && !twice.observer, JSON.stringify(twice));
  await context.close();
}

async function circleTests(browser) {
  // docked geometry, size, roundness, ring per state, label
  let {context, page, errors} = await open(browser, {data: variants.sample, state: {collapsed: true}});
  await settle(page);
  let o = await page.locator(".up-orb").boundingBox(), r = await rootBox(page);
  const geo = await page.evaluate(() => { const b = s => document.querySelector(s).getBoundingClientRect().toJSON(); return {hdr: b("header[class*=header_]"), inv: b("[class*=inviteButton_]")}; });
  const shape = await page.evaluate(() => { const cs = getComputedStyle(document.querySelector(".up-orb")); return {radius: cs.borderTopLeftRadius, position: getComputedStyle(document.querySelector(".up-root")).position, parent: document.querySelector(".up-root").parentNode === document.body,
    visible: [...document.querySelector(".up-root").children].filter(n => getComputedStyle(n).visibility === "visible").map(n => n.className)}; });
  check("docked: 32 px round circle, root is its box, fixed child of body", Math.abs(o.width - 32) <= 0.5 && Math.abs(o.height - 32) <= 0.5 && (shape.radius === "50%" || parseFloat(shape.radius) >= 16) && near(o, r, 0.5) && shape.position === "fixed" && shape.parent,
    JSON.stringify({o, r, shape}));
  check("docked: right edge 8 px left of the Invite button, centred on the header (±1 px)", Math.abs(o.x + o.width - (geo.inv.x - 8)) <= 1 && Math.abs(o.y + o.height / 2 - (geo.hdr.y + geo.hdr.height / 2)) <= 1,
    JSON.stringify({o, geo}));
  check("docked at rest: only the round button is visible (card hidden)", shape.visible.length === 1 && /up-orb/.test(shape.visible[0]), JSON.stringify(shape.visible));
  check("circle holds only the panel icon (bars), centred, about 15 px", await page.evaluate(() => {
    const o = document.querySelector(".up-orb"), i = o.querySelector("svg.up-icon-logo"), ob = o.getBoundingClientRect(), ib = i.getBoundingClientRect();
    return o.querySelectorAll("svg").length === 1 && Math.abs(ib.width - 15) < 1 && Math.abs((ib.x + ib.width / 2) - (ob.x + ob.width / 2)) < 1 && Math.abs((ib.y + ib.height / 2) - (ob.y + ob.height / 2)) < 1 && !o.textContent.trim(); }));
  let oi = await orbInfo(page);
  {
    const red = await open(browser, {data: variants.allmaxed, state: {collapsed: true}});
    await settle(red.page);
    const ri = await orbInfo(red.page);
    check("nothing ready: red ring + glow, square badge", ri.state === "blocked" && ri.ring.includes(RING.red) && ri.glow.includes(RING.red) && ri.badge === "red", JSON.stringify(ri));
    await red.context.close();
  }
  check("some blocked but some ready: amber ring + glow, amber badge, accurate aria-label", oi.state === "limited" && oi.ring.includes(RING.amber) && oi.glow.includes(RING.amber) && oi.badge === "amber" &&
    oi.label === "Usage: 3 ready, 2 limited, 2 blocked. Expand panel", JSON.stringify(oi));
  check("badge sits on the circle's top-right edge", await page.evaluate(() => {
    const ob = document.querySelector(".up-orb").getBoundingClientRect(), bb = document.querySelector(".up-orb-badge").getBoundingClientRect();
    const dx = bb.x + bb.width / 2 - (ob.x + 16), dy = bb.y + bb.height / 2 - (ob.y + 16), d = Math.hypot(dx, dy);
    return dx > 0 && dy < 0 && d > 11 && d < 20; }));
  check("circle: no mute badge", !oi.mute);
  check("circle: no endless or idle animation", await page.evaluate(() => new Promise(res => setTimeout(() => res(document.getAnimations().length === 0), 300))));
  await shot(page, "dock-limited");
  // hover card: content, below the circle, inside the window, never takes the pointer
  let t = await cardText(page);
  let c = await page.locator(".up-card").boundingBox();
  check("hover card: summary chips + ready names + back times", /Usage/.test(t) && /3 ready/.test(t) && /2 limited/.test(t) && /2 blocked/.test(t) && /claude-main, claude-team, agy-primary/.test(t) && /claude-work-2\s*in 3m/.test(t), t.replace(/\n/g, " | "));
  check("hover card opens below the circle, inside the window", c.y >= o.y + o.height + 4 && c.x >= 8 && c.x + c.width <= 1600 - 8 && c.y + c.height <= 900 - 8, JSON.stringify({c, o}));
  check("hover card ignores the pointer", await page.evaluate(() => getComputedStyle(document.querySelector(".up-card")).pointerEvents === "none"));
  await shot(page, "dock-hover");
  // the card survives a refresh with changed data: same nodes, still open, no replayed animation
  await page.evaluate(() => { window.__orb = document.querySelector(".up-orb"); window.__card = document.querySelector(".up-card"); });
  const changed = clone(variants.sample); changed.cards[0].used_percent = 33;
  await page.evaluate(d => { window.__UP.files["/BD/usage-panel/usage.json"] = d; window.plugin.refresh(); }, JSON.stringify(changed));
  const kept = await page.evaluate(() => ({same: window.__orb === document.querySelector(".up-orb") && window.__card === document.querySelector(".up-card"),
    open: getComputedStyle(document.querySelector(".up-card")).opacity === "1", anims: document.getAnimations().length}));
  check("refresh keeps the circle and open card (same nodes, still shown, no replay)", kept.same && kept.open && kept.anims === 0, JSON.stringify(kept));
  // not draggable: a press-and-drag that ends off the circle leaves it docked, closed and the saved state alone
  const st0 = await page.evaluate(() => JSON.stringify(window.plugin.state));
  const oc = centre(o);
  await page.mouse.move(oc.x, oc.y); await page.mouse.down();
  await page.mouse.move(oc.x + 150, oc.y + 200, {steps: 8}); await page.mouse.up(); await page.waitForTimeout(100);
  const od = await page.locator(".up-orb").boundingBox();
  check("docked circle is not draggable", await collapsed(page) && near(od, o, 0.5) && st0 === await page.evaluate(() => JSON.stringify(window.plugin.state)), JSON.stringify({o, od}));
  // click opens the panel at its own saved spot (default: 24 px from the right, y 80); collapse returns to the dock
  await page.locator(".up-orb").click(); await settle(page);
  let p = await rootBox(page);
  check("click expands at the panel's saved position, not at the dock", !(await collapsed(page)) && Math.abs(1600 - (p.x + p.width) - 24) <= 1 && Math.abs(p.y - 80) <= 1, JSON.stringify(p));
  // dragging the expanded panel leaves the dock alone
  const dock0 = await page.evaluate(() => JSON.stringify(window.plugin.state.dock));
  const hb = await page.locator(".up-header").boundingBox();
  await page.mouse.move(hb.x + 40, hb.y + 10); await page.mouse.down();
  await page.mouse.move(700, 330, {steps: 8}); await page.mouse.up();
  const pd = await rootBox(page);
  await page.locator(".up-toggle").click(); await settle(page);
  const oBack = await page.locator(".up-orb").boundingBox();
  check("collapse returns to the dock; dragging the panel did not move the dock", near(oBack, DOCK, 1) && dock0 === await page.evaluate(() => JSON.stringify(window.plugin.state.dock)), JSON.stringify({oBack, dock0}));
  await page.locator(".up-orb").click(); await settle(page);
  p = await rootBox(page);
  check("expand again opens exactly where the panel was dragged", near(p, pd, 1), JSON.stringify({pd, p}));
  await page.keyboard.press("Escape");
  // double click on the circle ends expanded (the panel opens elsewhere, so the second click lands on Discord)
  await page.locator(".up-orb").dblclick(); await settle(page);
  check("double-click on the circle leaves it expanded", !(await collapsed(page)));
  await page.locator(".up-toggle").click(); // the second click focused the page behind, so Esc would not reach the panel
  // keyboard: Enter expands and focuses the chevron; Esc collapses back to the focused circle; Space expands
  await page.locator(".up-orb").focus();
  await page.keyboard.press("Enter");
  const k1 = await page.evaluate(() => ({c: document.querySelector(".up-root").classList.contains("up-collapsed"), f: document.activeElement.className}));
  await page.keyboard.press("Escape");
  const k2 = await page.evaluate(() => ({c: document.querySelector(".up-root").classList.contains("up-collapsed"), f: document.activeElement.className}));
  await page.keyboard.press("Tab"); await page.keyboard.press("Shift+Tab"); // keyboard focus shows the card (:focus-visible)
  const kc = await page.evaluate(() => getComputedStyle(document.querySelector(".up-card")).visibility);
  await page.keyboard.press(" ");
  const k3 = await page.evaluate(() => document.querySelector(".up-root").classList.contains("up-collapsed"));
  check("keyboard: Enter expands (focus to chevron), Esc collapses (focus to circle), Space expands", !k1.c && /up-toggle/.test(k1.f) && k2.c && /up-orb/.test(k2.f) && !k3, JSON.stringify({k1, k2, k3}));
  check("keyboard focus on the circle shows the card", kc === "visible", kc);
  await page.waitForTimeout(600);
  await page.locator(".up-header .up-title").dblclick(); await settle(page);
  const dh = await collapsed(page);
  await page.locator(".up-orb").click(); await page.waitForTimeout(600);
  await page.locator(".up-toggle").dblclick(); await settle(page);
  check("header double-click still collapses; double-clicking the chevron stays collapsed", dh && await collapsed(page));
  check("no page errors (circle)", errors.length === 0, errors.join("; "));
  await context.close();

  // tracking: sidebar resize, window resize, header gone (DMs) and back
  ({context, page, errors} = await open(browser, {data: variants.limited, state: {collapsed: true}}));
  await settle(page);
  const inviteX = () => page.evaluate(() => { const i = document.querySelector("[class*=inviteButton_]"); return i ? i.getBoundingClientRect().x : null; });
  await page.evaluate(() => window.setSidebarWidth(500)); await page.waitForTimeout(150);
  o = await page.locator(".up-orb").boundingBox();
  check("follows a sidebar resize (ResizeObserver)", Math.abs(o.x + 32 - ((await inviteX()) - 8)) <= 1 && Math.abs(o.x - 422) <= 1, JSON.stringify(o));
  await page.evaluate(() => window.setSidebarWidth(null));
  await page.setViewportSize({width: 800, height: 600}); await page.waitForTimeout(150); // sidebar is min(374px, 40vw) = 320
  o = await page.locator(".up-orb").boundingBox();
  check("follows a window resize", Math.abs(o.x + 32 - ((await inviteX()) - 8)) <= 1 && Math.abs(o.x - 242) <= 1 && Math.abs(o.y - 42) <= 1, JSON.stringify(o));
  t = await cardText(page); c = await page.locator(".up-card").boundingBox();
  check("small window: card below the circle and inside the window", c.y >= o.y + o.height + 4 && c.x >= 8 && c.x + c.width <= 800 - 8 && c.y + c.height <= 600 - 8, JSON.stringify({o, c}));
  await shot(page, "dock-small-window");
  await page.mouse.move(600, 500);
  await page.waitForTimeout(1200);
  const savedDock = await page.evaluate(() => window.__store.UsagePanel.state.dock);
  check("dock spot remembered in saved state", savedDock && savedDock.x === 242 && savedDock.y === 42, JSON.stringify(savedDock));
  await page.evaluate(() => { window.fakeHeader(false); window.setSidebarWidth(600); });
  await page.waitForTimeout(1200);
  o = await page.locator(".up-orb").boundingBox();
  check("header gone (DMs): circle stays at the last known dock", near(o, {x: 242, y: 42}, 0.5), JSON.stringify(o));
  await shot(page, "dock-no-header");
  await page.evaluate(() => window.fakeHeader(true));
  await page.waitForTimeout(1200);
  o = await page.locator(".up-orb").boundingBox();
  check("header back: circle re-docks within a second (new sidebar width)", Math.abs(o.x + 32 - ((await inviteX()) - 8)) <= 1 && Math.abs(o.x - 522) <= 1, JSON.stringify(o));
  check("no page errors (tracking)", errors.length === 0, errors.join("; "));
  await context.close();
  // no Invite button: 8 px inside the header's right edge
  ({context, page, errors} = await open(browser, {data: variants.limited, state: {collapsed: true}, invite: false}));
  await settle(page);
  o = await page.locator(".up-orb").boundingBox();
  check("no Invite button: right edge 8 px inside the header", Math.abs(o.x + 32 - (374 - 8)) <= 1 && Math.abs(o.y - 42) <= 1, JSON.stringify(o));
  await context.close();
  // no header from the start: saved dock, else the default spot
  ({context, page, errors} = await open(browser, {data: variants.limited, state: {collapsed: true}, header: false}));
  await settle(page);
  o = await page.locator(".up-orb").boundingBox();
  check("no header and no saved dock: default spot 296, 41", near(o, {x: 296, y: 41}, 0.5), JSON.stringify(o));
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.limited, state: {collapsed: true, dock: {x: 150, y: 60}}, header: false}));
  await settle(page);
  o = await page.locator(".up-orb").boundingBox();
  check("no header: saved dock used", near(o, {x: 150, y: 60}, 0.5), JSON.stringify(o));
  await context.close();

  // 1.9.0: mute moved to ControlsPanel. Saved state from 1.8 (muted: true) must not mute, unmute or touch Discord's
  // volume or the browser's audio functions, on start or on stop; the saved keys stay for ControlsPanel to take over.
  ({context, page, errors} = await open(browser, {data: variants.allfine, state: {collapsed: true, muted: true, savedVolume: 100}}));
  await settle(page);
  oi = await orbInfo(page);
  const quiet = await page.evaluate(() => {
    const calls = [];
    BdApi.Webpack = {getStore: () => ({getOutputVolume: () => 0}), getByKeys: () => ({setOutputVolume: v => calls.push(v)})};
    const natives = () => [HTMLMediaElement.prototype.play, AudioNode.prototype.connect, AudioNode.prototype.disconnect].every(f => /native code/.test(String(f)));
    const atStart = natives();
    window.plugin.stop();
    const afterStop = natives();
    window.plugin.start();
    const a = new Audio(); a.play().catch(() => {});
    return {calls, atStart, afterStop, afterRestart: natives(), audioMuted: a.muted, muteButton: document.querySelectorAll('.up-root [data-act="mute"]').length,
      saved: window.__store.UsagePanel.state};
  });
  check("1.8 muted state: no mute badge, label and card do not mention audio", !oi.mute && !/audio/i.test(oi.label) && !/audio/i.test(await cardText(page)), JSON.stringify(oi));
  check("no audio hooks: browser play/connect/disconnect stay native through start, stop, start", quiet.atStart && quiet.afterStop && quiet.afterRestart && quiet.audioMuted === false, JSON.stringify(quiet));
  check("stop/start never sets Discord's output volume", quiet.calls.length === 0, JSON.stringify(quiet.calls));
  await page.locator(".up-orb").click(); await settle(page);
  check("expanded: no mute button in the header", (await page.locator('.up-root [data-act="mute"]').count()) === 0 && quiet.muteButton === 0);
  check("saved 1.8 mute keys left for ControlsPanel", quiet.saved.muted === true && quiet.saved.savedVolume === 100, JSON.stringify(quiet.saved));
  await context.close();

  // sidebar hidden (ChannelPanes): title bar row Controls, Health, Usage from x 180, 30 px a slot; Usage is last
  ({context, page, errors} = await open(browser, {data: variants.allfine, state: {collapsed: true}}));
  const bar = [];
  for (const others of [[], ["hp-root"], ["dc-root"], ["dc-root", "hp-root"]]) {
    bar.push(await page.evaluate(async others => {
      document.documentElement.setAttribute("data-cv-nosidebar", "");
      const fakes = others.map(c => { const d = document.createElement("div"); d.className = c; document.body.appendChild(d); return d; });
      window.plugin.place();
      const r = document.querySelector(".up-root"), spot = [parseFloat(r.style.left), parseFloat(r.style.top)];
      fakes.forEach(d => d.remove());
      document.documentElement.removeAttribute("data-cv-nosidebar");
      window.plugin.place();
      return spot;
    }, others));
  }
  check("sidebar hidden: Usage at x 180 / 210 / 210 / 240 (alone, +Health, +Controls, +both), y 4", JSON.stringify(bar) === "[[180,4],[210,4],[210,4],[240,4]]", JSON.stringify(bar));
  await context.close();

  // 1.10.0: palettes moved to ControlsPanel's Look section. A saved palette is ignored, no swatches, and start/stop never
  // touch data-cv-palette on <html> (ControlsPanel owns it).
  ({context, page, errors} = await open(browser, {data: variants.allfine, state: {palette: "ember"}}));
  const pal = await page.evaluate(() => {
    const html = document.documentElement, at = [html.getAttribute("data-cv-palette")];
    html.setAttribute("data-cv-palette", "violet");
    window.plugin.stop(); at.push(html.getAttribute("data-cv-palette"));
    window.plugin.start(); at.push(html.getAttribute("data-cv-palette"));
    return {at, swatches: document.querySelectorAll(".up-swatch, .up-palettes, [data-act=palette]").length, footer: !!document.querySelector(".up-footer")};
  });
  check("no palette: saved palette ignored, no swatches, start/stop leave data-cv-palette alone", JSON.stringify(pal.at) === '[null,"violet","violet"]' && pal.swatches === 0 && pal.footer, JSON.stringify(pal));
  await context.close();

  // old saved state: a v1.6/1.7 collapsed panel pinned 50 px from the right at y 300 simply docks; those fields stay the panel's
  ({context, page, errors} = await open(browser, {data: variants.sample, state: {collapsed: true, right: 50, y: 300, w: 420, h: 500, view: "accounts"}}));
  await settle(page);
  r = await rootBox(page);
  check("old saved state: collapsed circle docks", near(r, DOCK, 1) && Math.abs(r.width - 32) <= 0.5, JSON.stringify(r));
  await page.locator(".up-orb").click(); await settle(page);
  r = await rootBox(page);
  const stOld = await page.evaluate(() => window.__store.UsagePanel.state);
  check("old saved state: expands at right 50 / y 300 with the saved size", Math.abs(1600 - (r.x + r.width) - 50) <= 1 && Math.abs(r.y - 300) <= 1 && Math.abs(r.width - 420) <= 1 && Math.abs(r.height - 500) <= 1 && stOld.right === 50 && stOld.y === 300,
    JSON.stringify({r, stOld}));
  await context.close();

  // reduced motion: no scale/fade
  ({context, page, errors} = await open(browser, {data: variants.sample, state: {collapsed: true}, reducedMotion: "reduce"}));
  const rm = await page.evaluate(() => ({a: getComputedStyle(document.querySelector(".up-orb")).animationName, t: getComputedStyle(document.querySelector(".up-card")).transitionDuration}));
  await page.locator(".up-orb").click();
  const ra = await page.evaluate(() => document.getAnimations().length);
  check("prefers-reduced-motion: no circle animation, no card fade, no grow", rm.a === "none" && /^0s/.test(rm.t) && ra === 0, JSON.stringify({rm, ra}));
  await context.close();
}

async function dockTests(browser) {
  // 1. old state without mode -> floating with unchanged rect
  const oldState = {x: 140, y: 120, right: null, w: 380, h: 420, collapsed: false};
  let {context, page, errors} = await open(browser, {data: variants.sample, state: oldState});
  const rect0 = await rootBox(page);
  check("dock: old state -> floating with unchanged rect", Math.abs(rect0.x - 140) <= 1 && Math.abs(rect0.y - 120) <= 1 && Math.abs(rect0.width - 380) <= 1 && Math.abs(rect0.height - 420) <= 1 && !(await page.locator("#dk-dock-col").count()), JSON.stringify(rect0));

  // 2. mode button -> root inside column, mode saved, #dk-dock-css present, grip hidden, arrow keys no-op
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(80);
  const att = await page.evaluate(() => {
    const col = document.getElementById("dk-dock-col"), root = document.querySelector(".up-root"), grip = document.querySelector(".up-grip");
    const btn = document.querySelector('[data-act="mode"]');
    return {inCol: !!(col && col.contains(root)), css: !!document.getElementById("dk-dock-css"), mode: window.__store.UsagePanel.state.mode,
      cls: root.classList.contains("up-attached"), pressed: btn.getAttribute("aria-pressed"), title: btn.title,
      gripHidden: getComputedStyle(grip).display === "none"};
  });
  check("dock: mode button attaches root inside column, saves mode, adds #dk-dock-css", att.inCol && att.css && att.mode === "attached" && att.cls && att.pressed === "true" && att.title === "Float" && att.gripHidden, JSON.stringify(att));
  const attachedBox = await rootBox(page);
  await page.locator(".up-header").focus();
  await page.keyboard.press("ArrowLeft");
  const afterArrow = await rootBox(page);
  check("dock: header arrow keys no-op while attached", near(attachedBox, afterArrow, 0.5), JSON.stringify({attachedBox, afterArrow}));

  // 3. collapse -> circle, column and style gone; expand -> back in column
  await page.locator(".up-toggle").click();
  await settle(page);
  const colGone = await page.evaluate(() => ({col: !!document.getElementById("dk-dock-col"), css: !!document.getElementById("dk-dock-css"), collapsed: document.querySelector(".up-root").classList.contains("up-collapsed")}));
  const orbBox = await rootBox(page);
  check("dock: collapse -> circle, column and style gone", !colGone.col && !colGone.css && colGone.collapsed && near(orbBox, DOCK, 1), JSON.stringify({colGone, orbBox}));
  await page.locator(".up-orb").click();
  await settle(page);
  const backIn = await page.evaluate(() => ({inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".up-root"))), css: !!document.getElementById("dk-dock-css")}));
  check("dock: expand returns panel to column", backIn.inCol && backIn.css, JSON.stringify(backIn));

  // 4. float again -> previous x/y/w/h restored
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(80);
  const floatBack = await rootBox(page);
  const floatInfo = await page.evaluate(() => ({col: !!document.getElementById("dk-dock-col"), css: !!document.getElementById("dk-dock-css"), mode: window.__store.UsagePanel.state.mode}));
  check("dock: float again restores previous x/y/w/h and removes column", !floatInfo.col && !floatInfo.css && floatInfo.mode === "float" && Math.abs(floatBack.x - 140) <= 1 && Math.abs(floatBack.y - 120) <= 1 && Math.abs(floatBack.width - 380) <= 1 && Math.abs(floatBack.height - 420) <= 1, JSON.stringify({floatBack, floatInfo}));

  // 5. quick drop at right edge (< 300 ms) stays floating; hold >= 300 ms shows hint and attaches on drop
  const hbQ = await page.locator(".up-header").boundingBox();
  await page.mouse.move(hbQ.x + 40, hbQ.y + 10); await page.mouse.down();
  await page.mouse.move(1590, 200, {steps: 4});
  const quickHint = await page.evaluate(() => { const h = document.querySelector(".dk-hint"); return !!(h && getComputedStyle(h).display !== "none"); });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const quickRes = await page.evaluate(() => ({mode: window.__store.UsagePanel.state.mode, inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".up-root")))}));
  check("dock: quick drop at right edge (< 300 ms) shows no hint and stays floating", !quickHint && quickRes.mode === "float" && !quickRes.inCol, JSON.stringify({quickHint, quickRes}));

  const hb0 = await page.locator(".up-header").boundingBox();
  await page.mouse.move(hb0.x + 40, hb0.y + 10); await page.mouse.down();
  await page.mouse.move(1590, 200, {steps: 4});
  await page.waitForTimeout(600);
  const hintOn = await page.evaluate(() => { const h = document.querySelector(".dk-hint"); return !!(h && getComputedStyle(h).display !== "none"); });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const dropAtt = await page.evaluate(() => {
    const h = document.querySelector(".dk-hint");
    return {inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".up-root"))),
      hintVisible: !!(h && getComputedStyle(h).display !== "none"), mode: window.__store.UsagePanel.state.mode};
  });
  check("dock: holding floating panel at right edge >= 300 ms shows hint and attaches on drop", hintOn && dropAtt.inCol && !dropAtt.hintVisible && dropAtt.mode === "attached", JSON.stringify({hintOn, dropAtt}));

  // 6. handle drag -> width clamped (min 280, max min(640, 45%)) and saved to DcDock/state
  const hBox = await page.locator(".dk-handle").boundingBox();
  await page.mouse.move(hBox.x + 2, hBox.y + 60); await page.mouse.down();
  await page.mouse.move(100, hBox.y + 60, {steps: 8}); await page.mouse.up();
  await page.waitForTimeout(60);
  const maxDrag = await page.evaluate(() => ({w: window.__dcDock.width(), saved: window.__store.DcDock && window.__store.DcDock.state && window.__store.DcDock.state.width}));
  const hBox2 = await page.locator(".dk-handle").boundingBox();
  await page.mouse.move(hBox2.x + 2, hBox2.y + 60); await page.mouse.down();
  await page.mouse.move(1590, hBox2.y + 60, {steps: 8}); await page.mouse.up();
  await page.waitForTimeout(60);
  const minDrag = await page.evaluate(() => ({w: window.__dcDock.width(), saved: window.__store.DcDock && window.__store.DcDock.state && window.__store.DcDock.state.width}));
  const hBox3 = await page.locator(".dk-handle").boundingBox();
  await page.mouse.move(hBox3.x + 2, hBox3.y + 60); await page.mouse.down();
  await page.mouse.move(hBox3.x - 100, hBox3.y + 60, {steps: 6}); await page.mouse.up();
  await page.waitForTimeout(60);
  const midDrag = await page.evaluate(() => ({w: window.__dcDock.width(), saved: window.__store.DcDock && window.__store.DcDock.state && window.__store.DcDock.state.width}));
  check("dock: handle drag clamps to [280, 640] and saves width", maxDrag.w === 640 && maxDrag.saved === 640 && minDrag.w === 280 && minDrag.saved === 280 && midDrag.w > 340 && midDrag.saved === midDrag.w, JSON.stringify({maxDrag, minDrag, midDrag}));

  // 7. header drag out (>= 24 px left of column) -> floating
  const colRect = await page.locator("#dk-dock-col").boundingBox();
  const ahb = await page.locator(".up-header").boundingBox();
  await page.mouse.move(ahb.x + 40, ahb.y + 10); await page.mouse.down();
  await page.mouse.move(colRect.x - 10, ahb.y + 10, {steps: 4});
  const stillAttached = await page.evaluate(() => window.plugin.state.mode === "attached");
  await page.mouse.move(colRect.x - 120, ahb.y + 80, {steps: 6});
  await page.mouse.up();
  await page.waitForTimeout(80);
  const draggedOut = await page.evaluate(() => ({mode: window.__store.UsagePanel.state.mode, col: !!document.getElementById("dk-dock-col"), inBody: document.querySelector(".up-root").parentNode === document.body}));
  check("dock: header drag out -> floating past 24 px threshold", stillAttached && draggedOut.mode === "float" && !draggedOut.col && draggedOut.inBody, JSON.stringify({stillAttached, draggedOut}));

  // 8. stop()+start() within 1.5 s -> column never removed; stop() alone -> gone after grace
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(80);
  const reload = await page.evaluate(async () => {
    const colBefore = document.getElementById("dk-dock-col");
    let removed = false;
    const obs = new MutationObserver(() => { if (!colBefore.isConnected) removed = true; });
    obs.observe(colBefore.parentNode, {childList: true});
    window.plugin.stop();
    const hasPh = !!document.querySelector(".dk-ph");
    await new Promise(r => setTimeout(r, 120));
    window.plugin.start();
    await new Promise(r => setTimeout(r, 60));
    obs.disconnect();
    const colAfter = document.getElementById("dk-dock-col");
    return {same: colBefore === colAfter, removed, hasPh, inCol: !!(colAfter && colAfter.contains(document.querySelector(".up-root")))};
  });
  check("dock: stop()+start() within 1.5 s keeps column (never removed)", reload.same && !reload.removed && reload.hasPh && reload.inCol, JSON.stringify(reload));

  const stopAlone = await page.evaluate(async () => {
    window.__dcDock.hint(true);
    window.plugin.stop();
    const h0 = document.querySelector(".dk-hint");
    const hintHiddenOnStop = !(h0 && getComputedStyle(h0).display !== "none");
    const duringGrace = !!document.getElementById("dk-dock-col");
    await new Promise(r => setTimeout(r, 1700));
    return {hintHiddenOnStop, duringGrace, colAfter: !!document.getElementById("dk-dock-col"), cssAfter: !!document.getElementById("dk-dock-css"), hintAfterTeardown: !!document.querySelector(".dk-hint")};
  });
  check("dock: stop() hides hint immediately and teardown removes column, style and hint after grace", stopAlone.hintHiddenOnStop && stopAlone.duringGrace && !stopAlone.colAfter && !stopAlone.cssAfter && !stopAlone.hintAfterTeardown, JSON.stringify(stopAlone));

  // 8b. stop() without window.__dcDock does not create a registry
  const noRegOnStop = await page.evaluate(() => {
    delete window.__dcDock;
    window.plugin.state.mode = "float";
    window.plugin.start();
    window.plugin.stop();
    const created = !!window.__dcDock;
    window.plugin.state.mode = "attached";
    return !created;
  });
  check("dock: stop() without existing registry does not create window.__dcDock", noRegOnStop);

  // 9. fake v0 window.__dcDock -> upgraded to v3 with entries kept
  const upgraded = await page.evaluate(() => {
    const dummy = document.createElement("div");
    dummy.id = "fake-v0-entry";
    document.body.appendChild(dummy);
    let destroyed = false;
    window.__dcDock = {
      v: 0,
      entries: new Map([["dummy", {el: dummy, order: 5, flex: "0 1 auto", minH: 100}]]),
      destroy() { destroyed = true; },
    };
    window.plugin.start();
    const reg = window.__dcDock;
    const ok = reg.v === 5 && destroyed && reg.has("dummy") && reg.has("usage") &&
      !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(dummy));
    reg.detach("dummy"); dummy.remove();
    return {ok, v: reg.v, destroyed};
  });
  check("dock: fake v0 window.__dcDock upgraded with entries kept", upgraded.ok, JSON.stringify(upgraded));
  check("dock: no page errors", errors.length === 0, errors.join("; "));
  await context.close();
}

async function demo(browser) {
  const dir = path.join(__dirname, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  const viewport = {width: 1280, height: 800};
  const {context, page} = await open(browser, {data: variants.sample, video: dir, viewport});
  const cap = s => page.evaluate(s => window.setCaption(s), s);
  const pause = ms => page.waitForTimeout(ms);
  const moveTo = async (loc, dx = 0, dy = 0) => { const b = await loc.boundingBox(); await page.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy, {steps: 12}); };
  await page.mouse.move(640, 400);
  await cap("By status: ready, limited, blocked (with time until back)"); await pause(2600);
  const iv = page.locator(".up-srow").filter({has: page.locator(".up-name", {hasText: /^claude-work$/})});
  await moveTo(iv); await pause(900);
  await cap("Click an account to see every limit"); await page.mouse.down(); await page.mouse.up(); await pause(1600);
  await moveTo(page.locator(".up-account-s .up-row").first(), -20); await pause(1400);
  await moveTo(iv); await page.mouse.down(); await page.mouse.up();
  await moveTo(page.locator(".up-srow", {hasText: "agy-secondary"})); await page.mouse.down(); await page.mouse.up(); await pause(500);
  await cap("Long limit names are shortened: 5h Gemini, 7d Claude/GPT"); await pause(2200);
  await page.mouse.down(); await page.mouse.up();
  await cap("By account: the full list, grouped as before");
  await moveTo(page.locator(".up-seg-btn", {hasText: "By account"})); await page.mouse.down(); await page.mouse.up(); await pause(2400);
  await moveTo(page.locator(".up-seg-btn", {hasText: "By status"})); await page.mouse.down(); await page.mouse.up(); await pause(500);
  await cap("Collapsed: who is ready, who comes back when");
  await moveTo(page.locator(".up-toggle")); await page.mouse.down(); await page.mouse.up(); await pause(2600);
  await cap("Drag anywhere; the panel stays inside the window");
  const hb = await page.locator(".up-header").boundingBox();
  await page.mouse.move(hb.x + 30, hb.y + 12, {steps: 8}); await page.mouse.down();
  await page.mouse.move(300, 300, {steps: 20}); await page.mouse.move(-200, 1200, {steps: 20}); await page.mouse.up(); await pause(1200);
  await moveTo(page.locator(".up-toggle")); await page.mouse.down(); await page.mouse.up(); await pause(700);
  await cap("Resize from the corner");
  const g = await page.locator(".up-grip").boundingBox();
  await page.mouse.move(g.x + 7, g.y + 7, {steps: 10}); await page.mouse.down();
  await page.mouse.move(g.x + 140, g.y - 160, {steps: 20}); await page.mouse.up(); await pause(1400);
  await cap("Old data is flagged as stale");
  await page.evaluate(d => { window.__UP.files["/BD/usage-panel/usage.json"] = d; window.plugin.refresh(); }, JSON.stringify(variants.stale));
  await pause(2600);
  await cap(""); await pause(300);
  const vid = page.video();
  await context.close();
  const src = await vid.path();
  const out = path.join(SHOTS, PREFIX + "demo.webm");
  fs.copyFileSync(src, out);
  fs.rmSync(dir, {recursive: true, force: true});
  results.push(["PASS", "video saved", out]);
}

function makeReportData(opts = {}) {
  const data = clone(sample);
  const fetchedMs = opts.fetchedMs !== undefined ? opts.fetchedMs : NOW - 5 * 60000;
  const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  data.report = {
    fetched_at: iso(fetchedMs),
    accounts: [
      {
        provider: "claude", account: "claude-main", plan: "Claude Max",
        resets: [{count: 1, kind: "Sonnet", use_within: "98d 17h", deadline_at: iso(NOW + (98 * 24 + 17) * 3600000)}],
        lines: opts.unknownLine ? [{kind: "text", text: opts.unknownLine}] : [],
      },
      {
        provider: "claude", account: "claude-team", plan: "Claude Team",
        resets: [{count: 1, kind: "general", use_within: "10d 7h", deadline_at: iso(NOW + (10 * 24 + 7) * 3600000)}],
        lines: [{kind: "extra_usage", label: "Extra usage", value: "$20.00 spent", text: "Extra usage: $20.00 spent"}],
      },
      {
        provider: "claude", account: "claude-work", plan: "Claude Max",
        resets: [{count: 1, kind: "general", use_within: "10d 7h", deadline_at: iso(NOW + (10 * 24 + 7) * 3600000)}],
        lines: [],
      },
      {
        provider: "claude", account: "claude-work-2", plan: "Claude Max",
        resets: [{count: 0, kind: "available", use_within: null, deadline_at: null}],
        lines: [],
      },
      {
        provider: "claude", account: "claude-unused-api", plan: "API key",
        resets: [],
        lines: [{kind: "note", text: "No local usage this month"}],
      },
      {
        provider: "claude", account: "claude-work-api", plan: "API key, local estimate",
        resets: [],
        lines: [
          {kind: "kv", label: "Today", value: "$0.0000 · 1 request", text: "Today: $0.0000 · 1 request"},
          {kind: "kv", label: "This month", value: "$4.20 · 100 requests", text: "This month: $4.20 · 100 requests"},
          {kind: "kv", label: "Tokens", value: "200 in · 50.0k out", text: "Tokens: 200 in · 50.0k out"},
          {kind: "kv", label: "Cache", value: "5.00M read · 200.0k write", text: "Cache: 5.00M read · 200.0k write"},
          {kind: "kv", label: "Models", value: "opus-4-5 (80), sonnet-4-5 (15), haiku-4-5 (5)", text: "Models: opus-4-5 (80), sonnet-4-5 (15), haiku-4-5 (5)"},
          {kind: "note", text: "Only Claude Code usage recorded on this Mac"},
        ],
      },
      {
        provider: "claude", account: "claude-main-api", plan: "API key, local estimate",
        resets: [],
        lines: [
          {kind: "kv", label: "Today", value: "$0.0000 · 1 request", text: "Today: $0.0000 · 1 request"},
          {kind: "kv", label: "This month", value: "$12.50 · 150 requests", text: "This month: $12.50 · 150 requests"},
          {kind: "kv", label: "Tokens", value: "300 in · 400.0k out", text: "Tokens: 300 in · 400.0k out"},
          {kind: "kv", label: "Cache", value: "25.00M read · 1.00M write", text: "Cache: 25.00M read · 1.00M write"},
          {kind: "kv", label: "Models", value: "sonnet-4-5 (140), <synthetic> (5), opus-4-5 (5)", text: "Models: sonnet-4-5 (140), <synthetic> (5), opus-4-5 (5)"},
          {kind: "note", text: "Only Claude Code usage recorded on this Mac"},
        ],
      },
      {
        provider: "codex", account: "codex-pro", plan: "Pro",
        resets: [{count: 2, kind: "full", use_within: "12d 8h", deadline_at: iso(NOW + (12 * 24 + 8) * 3600000)}],
        lines: [],
      },
      {
        provider: "codex", account: "codex-api", plan: null,
        resets: [],
        lines: [{kind: "note", text: "Live rate limits unavailable; no recent usage data"}],
      },
      {
        provider: "codex", account: "codex-alt", plan: null,
        resets: [],
        lines: [{kind: "note", text: "Live rate limits unavailable; no recent usage data"}],
      },
      {
        provider: "codex", account: "deepseek", plan: "API",
        resets: [],
        lines: [
          {kind: "balance", label: "Balance", used_percent: 46, left_percent: 54, detail: "$23.00 of $50.00 ref", value: "46% used · 54% left · $23.00 of $50.00 ref", text: "Balance: 46% used · 54% left · $23.00 of $50.00 ref"},
          {kind: "kv", label: "Paid", value: "$23.00 · Granted: $0.00", text: "Paid: $23.00 · Granted: $0.00"},
          {kind: "kv", label: "This month", value: "12.40M tokens · 14 sessions · partial", text: "This month: 12.40M tokens · 14 sessions · partial"},
          {kind: "kv", label: "Tokens", value: "in 11.80M · out 0.60M · cached 10.20M", text: "Tokens: in 11.80M · out 0.60M · cached 10.20M"},
          {kind: "note", text: "Balance: whole account · Usage: local Codex"},
        ],
      },
    ],
  };
  return data;
}

async function reportTests(browser) {
  // 1. missing report renders exactly as before (zero report DOM elements)
  let {context, page, errors} = await open(browser, {data: variants.sample});
  const noReportCounts = await page.evaluate(() => ({
    plans: document.querySelectorAll(".up-plan").length,
    pills: document.querySelectorAll(".up-reset-pill").length,
    reportSec: document.querySelectorAll(".up-sec-report").length,
    staleMark: document.querySelectorAll(".up-report-stale").length,
  }));
  check("report missing: renders exactly as before", noReportCounts.plans === 0 && noReportCounts.pills === 0 && noReportCounts.reportSec === 0 && noReportCounts.staleMark === 0 && errors.length === 0, JSON.stringify(noReportCounts));
  await context.close();

  // 2. fresh report: resets pills (Claude + Codex), plan labels, extra usage, report-only accounts, deepseek bar
  const repData = makeReportData();
  ({context, page, errors} = await open(browser, {data: repData}));
  let t = await text(page);
  // Summary chips still reflect only rate-limited accounts (3 ready, 2 limited, 2 blocked)
  check("report status view: summary chips unchanged by report-only accounts", /3 ready/.test(t) && /2 limited/.test(t) && /2 blocked/.test(t), t.split("\n").slice(0, 4).join(" | "));
  // Claude resets pills & tooltips
  const afPill = page.locator('[data-k="s:claude-team"] .up-reset-pill');
  const afPillText = await afPill.innerText();
  const afPillTip = await afPill.getAttribute("title");
  check("report: Claude resets pill count and deadline tooltip", /1 reset · 10d/.test(afPillText) && /10d 7h/.test(afPillTip) && /Oct/.test(afPillTip), afPillText + " | " + afPillTip.replace(/\n/g, " / "));
  const pPillText = await page.locator('[data-k="s:claude-main"] .up-reset-pill').innerText();
  check("report: Claude Sonnet resets pill", /1 Sonnet reset · 98d/.test(pPillText), pPillText);
  // Codex resets pill & tooltip
  const codexPill = page.locator('[data-k="s:codex-pro"] .up-reset-pill');
  const codexPillText = await codexPill.innerText();
  const codexPillTip = await codexPill.getAttribute("title");
  check("report: Codex full resets pill count and deadline tooltip", /2 full resets · 12d/.test(codexPillText) && /12d 8h/.test(codexPillTip) && /Oct/.test(codexPillTip), codexPillText + " | " + codexPillTip.replace(/\n/g, " / "));
  // 0 resets has no bright pill in header
  check("report: 0 available resets omits bright pill", (await page.locator('[data-k="s:claude-work-2"] .up-reset-pill').count()) === 0);
  // Report-only accounts rendered in status view
  check("report: report-only accounts rendered", /claude-unused-api/.test(t) && /claude-work-api/.test(t) && /claude-main-api/.test(t) && /deepseek/.test(t));
  check("report: fresh report has no stale marker", (await page.locator(".up-report-stale").count()) === 0);
  await shot(page, "report-status");

  // Expand claude-team (extra usage), claude-work-2 (0 available muted), deepseek (balance bar + kv + note)
  await page.locator(".up-srow", {hasText: "claude-team"}).click();
  await page.locator(".up-srow", {hasText: "claude-work-2"}).click();
  await page.locator(".up-srow", {hasText: "deepseek"}).click();
  t = await text(page);
  check("report: extra usage shown under claude-team", /Extra usage/.test(t) && /\$20\.00 spent/.test(t));
  check("report: 0 available shown muted when expanded", (await page.locator('[data-k="s:claude-work-2"] .up-extra-muted').innerText()).includes("0 available"));
  const dsBar = page.locator('[data-k="s:deepseek"] .up-balance-row .up-bar .up-fill');
  check("report: deepseek balance bar rendered with 46% width", (await dsBar.count()) === 1 && (await dsBar.getAttribute("style")).includes("46%"));
  check("report: deepseek kv lines and note shown", /Paid/.test(t) && /12\.40M tokens/.test(t) && /Balance: whole account/.test(t));
  // Expand codex-pro: credits shown once (from card), not duplicated
  await page.locator(".up-srow", {hasText: "codex-pro"}).click();
  check("report: codex credits not duplicated", (await page.locator('[data-k="s:codex-pro"] .up-credits').count()) === 1 && (await page.locator('[data-k="s:codex-pro"] .up-extra-row').count()) === 0);

  // Switch to By account view, expand deepseek and claude-work-api, capture screenshot
  await page.locator(".up-seg-btn", {hasText: "By account"}).click();
  const providerHeaders = await page.locator(".up-provider").allInnerTexts();
  check("report accounts view: each provider appears once", providerHeaders.length === 3, providerHeaders.join(", "));
  check("report accounts view: inline reset pill on claude-main header", /1 Sonnet reset · 98d/.test(await page.locator('[data-k="a:claude-main"] .up-account-name .up-reset-pill').innerText()));
  check("report accounts view: plan labels shown", (await page.locator('[data-k="a:claude-team"] .up-plan').innerText()) === "Claude Team" && (await page.locator('[data-k="a:codex-pro"] .up-plan').innerText()) === "Pro");
  await page.locator('[data-k="a:claude-work-api"] .up-account-name').click();
  await page.locator('[data-k="a:deepseek"] .up-account-name').click();
  t = await text(page);
  check("report accounts view: claude-work-api lines rendered", /\$4\.20/.test(t) && /opus-4-5 \(80\)/.test(t));
  check("report accounts view: no page errors", errors.length === 0, errors.join("; "));
  await shot(page, "report-accounts");
  await context.close();

  // 3. stale report (> 45 min old) shows muted "as of" marker and still renders extras
  const staleRep = makeReportData({fetchedMs: NOW - 55 * 60000});
  ({context, page, errors} = await open(browser, {data: staleRep}));
  const staleMark = page.locator(".up-report-stale");
  const staleMarkText = await staleMark.innerText();
  const staleMarkTip = await staleMark.getAttribute("title");
  check("report stale: shows 'as of' marker with tooltip and keeps extras", /as of \d{1,2}:\d{2}/i.test(staleMarkText) && /55 min ago/.test(staleMarkTip) && (await page.locator(".up-reset-pill").count()) >= 3 && errors.length === 0, staleMarkText + " | " + staleMarkTip);
  await page.locator(".up-srow", {hasText: "claude-team"}).click();
  await page.locator(".up-srow", {hasText: "deepseek"}).click();
  await shot(page, "report-stale");
  await context.close();

  // 4. unknown line passes through cleanly
  const unkRep = makeReportData({unknownLine: "Promo bonus: 3x rate limit boost"});
  ({context, page, errors} = await open(browser, {data: unkRep, state: {view: "accounts"}}));
  const unkText = await page.locator('[data-k="a:claude-main"] .up-extra-plain').innerText();
  check("report unknown line passes through", unkText === "Promo bonus: 3x rate limit boost" && errors.length === 0, unkText);
  await context.close();
}

async function reportDemo(browser) {
  const dir = path.join(SHOTS, "video-report-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const viewport = {width: 960, height: 680};
  const {context, page} = await open(browser, {
    data: makeReportData(),
    cursor: true,
    viewport,
    state: {collapsed: true, right: 24, y: 24},
  });
  await settle(page);
  const frames = [];
  const cdp = await context.newCDPSession(page);
  cdp.on("Page.screencastFrame", f => {
    const file = "f" + String(frames.length + 1).padStart(5, "0") + ".jpg";
    fs.writeFileSync(path.join(dir, file), Buffer.from(f.data, "base64"));
    frames.push({file, ts: f.metadata.timestamp});
    cdp.send("Page.screencastFrameAck", {sessionId: f.sessionId}).catch(() => {});
  });
  await cdp.send("Page.startScreencast", {format: "jpeg", quality: 82, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1});
  const cap = s => page.evaluate(s => window.setCaption(s), s);
  const pause = ms => page.waitForTimeout(ms);
  const moveTo = async (loc, steps = 12) => { const b = await loc.boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, {steps}); };

  await page.mouse.move(480, 340);
  await cap("Open the Usage panel from the docked circle"); await pause(700);
  await moveTo(page.locator(".up-orb")); await pause(400);
  await page.mouse.down(); await page.mouse.up(); await pause(900);

  await cap("Available resets stand out as pills with countdowns");
  await moveTo(page.locator('[data-k="s:claude-team"] .up-reset-pill')); await pause(1400);
  await moveTo(page.locator('[data-k="s:codex-pro"] .up-reset-pill')); await pause(1400);

  await cap("Expand an account for limits and Extra usage");
  await moveTo(page.locator(".up-srow", {hasText: "claude-team"})); await page.mouse.down(); await page.mouse.up(); await pause(1100);

  await cap("Report-only accounts: DeepSeek balance bar & API spend");
  await moveTo(page.locator(".up-srow", {hasText: "deepseek"})); await page.mouse.down(); await page.mouse.up(); await pause(1400);

  await cap("By account: plan labels and inline reset pills");
  await moveTo(page.locator(".up-seg-btn", {hasText: "By account"})); await page.mouse.down(); await page.mouse.up(); await pause(1500);

  await cap(""); await pause(300);
  await cdp.send("Page.stopScreencast");
  await context.close();
  if (frames.length < 2) throw new Error("no screencast frames");
  const lines = [];
  frames.forEach((f, i) => { lines.push("file '" + f.file + "'", "duration " + Math.max(0.01, (frames[i + 1] || {ts: f.ts + 0.3}).ts - f.ts).toFixed(3)); });
  lines.push("file '" + frames[frames.length - 1].file + "'");
  fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
  const out = path.join(SHOTS, PREFIX + "report-demo.mp4");
  execFileSync(process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out], {cwd: dir, stdio: "inherit"});
  fs.rmSync(dir, {recursive: true, force: true});
  results.push(["PASS", "report demo video saved (" + Math.round(fs.statSync(out).size / 1024) + " KB)", out]);
}

main().catch(e => { console.error(e); process.exitCode = 1; });
