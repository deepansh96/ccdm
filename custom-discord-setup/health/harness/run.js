// Headless test run for HealthPanel. Usage (from anywhere):
//   PW=<path to playwright-core> CHROME=<headless shell binary> node health/harness/run.js [--video]
// Writes data variants to health/harness/data/, screenshots to health/shots/ (cropped to the panel),
// and with --video one short demo (health/shots/health-demo.mp4), recorded with the DevTools screencast
// and encoded by the system ffmpeg (FFMPEG=..., default /opt/homebrew/bin/ffmpeg).
const path = require("path"), fs = require("fs");
const {chromium} = require(process.env.PW || "playwright-core");
const HEALTH = path.resolve(__dirname, "..");
const DEV = path.resolve(HEALTH, "..");
const SHOTS = process.env.SHOT_DIR || path.join(HEALTH, "shots");
const DATA_DIR = path.join(__dirname, "data");
const PAGE = "file://" + path.join(__dirname, "harness.html");
const HEALTH_PATH = "/BD/usage-panel/health.json";
const USAGE_PATH = "/BD/usage-panel/usage.json";
const PLUGIN_SRC = fs.readFileSync(path.join(HEALTH, "HealthPanel.plugin.js"), "utf8");
const USAGE_SRC = fs.readFileSync(path.join(DEV, "UsagePanel.plugin.js"), "utf8"); // read-only
fs.mkdirSync(SHOTS, {recursive: true});
fs.mkdirSync(DATA_DIR, {recursive: true});

// Usage sample (read-only, from the UsagePanel dev folder) so both panels can be shown together.
const usageSample = fs.readFileSync(path.join(DEV, "usage.sample.json"), "utf8");
const NOW = Date.parse(JSON.parse(usageSample).generated_at) + 7 * 60000;
const GEN = NOW - 4000;
const clone = o => JSON.parse(JSON.stringify(o));

// ---- data variants ----
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function series(n, f) { return Array.from({length: n}, (_, i) => Math.round(f(i, n) * 10) / 10); }

function healthy() {
  const r = rng(7), n = 120, genS = Math.round(GEN / 1000);
  const t = Array.from({length: n}, (_, i) => genS - 15 * (n - 1 - i));
  return {
    version: 1, generated_at: new Date(GEN).toISOString().replace(/\.\d+Z$/, "Z"), interval_s: 15,
    host: {model_name: "MacBook Pro", model_id: "Mac15,6", chip: "Apple M3 Pro", cores: 12, p_cores: 6, e_cores: 6, memory_gb: 32},
    cpu: {available: true, percent: 14.0, p_percent: 12.0, e_percent: 18.0, cores: 12, p_cores: 6, e_cores: 6, load: [2.4, 2.8, 3.0], sample_s: 15},
    memory: {available: true, total_mb: 32768, used_mb: 19333, app_mb: 9800, wired_mb: 4533, compressed_mb: 5000, cached_mb: 8000, used_percent: 59.0,
      swap_used_mb: 512, swap_total_mb: 2048, pressure: "normal", pressure_level: 1, free_percent: 61, swapins_per_s: 0, swapouts_per_s: 0},
    disk: {available: true, path: "/System/Volumes/Data", total_gb: 500.0, free_gb: 215.0, used_percent: 57.0},
    battery: {available: true, percent: 82, on_ac: false, charging: false, full: false, minutes_left: 340, minutes_to_full: null, cycle_count: 120, design_cycles: 1000,
      max_capacity: 95, condition: "Normal", temperature_c: 31.4, power_w: 9.8, adapter_w: null, adapter_name: null, power_mode: "automatic"},
    thermal: {available: true, pressure_level: 0, pressure: "nominal", soc_max_c: 48.6, soc_avg_c: 44.1, soc_sensors: 32, ssd_c: 34},
    gpu: {available: true, percent: 9, renderer_percent: 8, tiler_percent: 3, memory_mb: 1430},
    network: {available: true, interfaces: ["en0"], rx_bps: 48200, tx_bps: 9100},
    processes: {available: true, method: "delta", sample_s: 15, count: 420, footprint_readable: 340,
      top_cpu: [{name: "Discord", count: 7, cpu: 18.4, mem_mb: 1430}, {name: "WindowServer", count: 1, cpu: 9.1, mem_mb: 46}, {name: "Safari", count: 14, cpu: 6.2, mem_mb: 2253},
        {name: "node", count: 8, cpu: 3.8, mem_mb: 980}, {name: "kernel_task", count: 1, cpu: 2.9, mem_mb: 12}],
      top_mem: [{name: "Safari", count: 14, cpu: 6.2, mem_mb: 2253}, {name: "Discord", count: 7, cpu: 18.4, mem_mb: 1430}, {name: "Code", count: 10, cpu: 1.2, mem_mb: 1210},
        {name: "node", count: 8, cpu: 3.8, mem_mb: 980}, {name: "Music", count: 3, cpu: 0.6, mem_mb: 640}]},
    uptime: {available: true, boot_time: genS - 325000, seconds: 325000},
    unavailable: {},
    history: {t,
      cpu: series(n, () => 10 + r() * 9), mem: series(n, i => 57 + i / 60 + r()), gpu: series(n, () => 6 + r() * 6), soc: series(n, () => 46 + r() * 4),
      swap: series(n, () => 512), rx: series(n, () => 20000 + r() * 60000), tx: series(n, () => 4000 + r() * 9000), batt: series(n, i => 90 - i * 8 / 119), power: series(n, () => 9 + r() * 2)},
    collector: {wall_s: 0.2, cpu_s: 0.1},
  };
}
const setTail = (arr, k, f) => { for (let i = arr.length - k; i < arr.length; i++) arr[i] = Math.round(f(i) * 10) / 10; };

const variants = {};
variants.healthy = healthy();
{ const d = variants.cpu = healthy(); const r = rng(3);
  Object.assign(d.cpu, {percent: 96.4, p_percent: 99.1, e_percent: 89.5, load: [18.42, 12.1, 6.3]});
  setTail(d.history.cpu, 10, () => 93 + r() * 5);
  Object.assign(d.thermal, {soc_max_c: 93.4, soc_avg_c: 86.2}); setTail(d.history.soc, 14, i => 70 + (i - 105) * 1.6);
  d.processes.top_cpu = [{name: "Xcode", count: 16, cpu: 960.0, mem_mb: 16384}, {name: "WindowServer", count: 1, cpu: 41.8, mem_mb: 46}, {name: "Discord", count: 7, cpu: 33.1, mem_mb: 1430},
    {name: "node", count: 12, cpu: 21.0, mem_mb: 2048}, {name: "mds_stores", count: 2, cpu: 14.2, mem_mb: 120}];
  d.battery = Object.assign(d.battery, {on_ac: true, charging: true, full: false, percent: 64, minutes_left: null, minutes_to_full: 48, power_w: 68.4, adapter_w: 96, adapter_name: "96W USB-C Power Adapter"}); }
{ const d = variants.memory = healthy();
  Object.assign(d.memory, {used_mb: 31785, app_mb: 15000, wired_mb: 5785, compressed_mb: 11000, cached_mb: 500, used_percent: 97.0, swap_used_mb: 12288, swap_total_mb: 16384,
    pressure: "critical", pressure_level: 4, free_percent: 6, swapins_per_s: 12.4, swapouts_per_s: 48.2});
  setTail(d.history.mem, 40, i => 90 + (i - 80) / 6); setTail(d.history.swap, 40, i => 2000 + (i - 80) * 320);
  d.processes.top_mem = [{name: "Xcode", count: 16, cpu: 88.0, mem_mb: 16384}, {name: "Docker", count: 12, cpu: 7.6, mem_mb: 5120}, {name: "Safari", count: 14, cpu: 6.2, mem_mb: 2253},
    {name: "node", count: 8, cpu: 3.8, mem_mb: 1800}, {name: "Discord", count: 7, cpu: 18.4, mem_mb: 1430}]; }
{ const d = variants.disk = healthy(); Object.assign(d.disk, {free_gb: 6.2, used_percent: 98.8}); }
{ const d = variants.warn = healthy(); Object.assign(d.disk, {free_gb: 18, used_percent: 96.4}); } // one warning, nothing critical
{ const d = variants.battery = healthy();
  Object.assign(d.battery, {percent: 8, minutes_left: 22, power_w: 31.2}); setTail(d.history.batt, 120, i => 30 - i * 22 / 119); }
{ const d = variants.ac = healthy();
  Object.assign(d.battery, {percent: 100, on_ac: true, charging: false, full: true, minutes_left: null, power_w: 18.6, adapter_w: 96, adapter_name: "96W USB-C Power Adapter"});
  d.history.batt = d.history.batt.map(() => 100); }
{ const d = variants.stale = healthy(); d.generated_at = new Date(NOW - 6 * 60000).toISOString(); }
{ const d = variants.unavailable = healthy();
  d.thermal = {available: false, reason: "thermal pressure and temperature sensors both unavailable"};
  d.gpu = {available: false, reason: "no IOAccelerator PerformanceStatistics"};
  d.unavailable = {thermal: d.thermal.reason, gpu: d.gpu.reason}; }
{ const d = variants.firstrun = healthy(); const keep = d.history.t.length - 1;
  for (const k of Object.keys(d.history)) d.history[k] = d.history[k].slice(keep);
  d.network.rx_bps = null; d.network.tx_bps = null; d.network.reason = "first sample; rates appear on the next run";
  d.processes.method = "ps-average"; d.processes.sample_s = null; }
{ const d = variants.longnames = healthy();
  d.processes.top_cpu[0] = {name: "com.apple.WebKit.WebContent.Some.Extremely.Long.Service.Name", count: 31, cpu: 48.2, mem_mb: 3100};
  d.processes.top_cpu[2] = {name: "demo-server (v1.0.0) with a very long title", count: 1, cpu: 6.0, mem_mb: 2048}; }
{ const d = variants.gaps = healthy(); // Mac slept for 8 minutes in the middle
  const cut = [50, 82]; for (const k of Object.keys(d.history)) d.history[k].splice(cut[0], cut[1] - cut[0]); }
for (const [name, v] of Object.entries(variants)) fs.writeFileSync(path.join(DATA_DIR, name + ".json"), JSON.stringify(v));
const MALFORMED = '{"generated_at": "2026-10-15T12:00:00Z", "cpu": {"available": tr';
fs.writeFileSync(path.join(DATA_DIR, "malformed.json"), MALFORMED);
const LIVE_FILE = path.join(HEALTH, "dev-out", "health.json"); // written by the real collector on this Mac
const live = fs.existsSync(LIVE_FILE) ? fs.readFileSync(LIVE_FILE, "utf8") : null;

const results = [];
const check = (name, ok, extra) => { results.push([ok ? "PASS" : "FAIL", name, ok ? "" : String(extra || "").slice(0, 400)]); };

async function open(browser, opts = {}) {
  const viewport = opts.viewport || {width: 1600, height: 900};
  const context = await browser.newContext({viewport, deviceScaleFactor: opts.video ? 1 : Number(process.env.DSF || 2),
    locale: "en-US", timezoneId: "UTC", reducedMotion: opts.reducedMotion || "no-preference",
  });
  const files = {};
  if (opts.text !== undefined) files[HEALTH_PATH] = opts.text;
  else if (opts.data) files[HEALTH_PATH] = JSON.stringify(opts.data);
  if (opts.withUsage) files[USAGE_PATH] = usageSample;
  await context.addInitScript(hp => { window.__HP = hp; }, {files, now: opts.now || NOW, state: opts.state || null, usageState: opts.usageState || null, usageSrc: opts.withUsage ? USAGE_SRC : null, cursor: !!opts.video,
    header: opts.header !== false, invite: opts.invite !== false});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(PAGE);
  await page.waitForSelector(".hp-root .hp-header, .hp-root .hp-orb");
  if (opts.state && opts.state.collapsed) await page.waitForTimeout(250); // the circle scales in once (140 ms)
  return {context, page, errors};
}

async function shot(page, name, opts = {}) {
  await page.waitForTimeout(260); // let one-shot transitions (under 200 ms) finish
  const sel = opts.selector || ".hp-root";
  const boxes = [];
  for (const s of sel.split(",")) boxes.push(await page.locator(s.trim()).boundingBox());
  for (const card of [".hp-card", ".up-card"]) // include an open hover card
    if (await page.evaluate(c => { const n = document.querySelector(c); return !!n && getComputedStyle(n).visibility === "visible"; }, card)) boxes.push(await page.locator(card).boundingBox());
  const pad = opts.pad === undefined ? 12 : opts.pad;
  const vp = page.viewportSize();
  const x0 = Math.max(0, Math.min(...boxes.map(b => b.x)) - pad), y0 = Math.max(0, Math.min(...boxes.map(b => b.y)) - pad);
  const x1 = Math.min(vp.width, Math.max(...boxes.map(b => b.x + b.width)) + pad), y1 = Math.min(vp.height, Math.max(...boxes.map(b => b.y + b.height)) + pad);
  await page.screenshot({path: path.join(SHOTS, name + ".png"), clip: {x: x0, y: y0, width: x1 - x0, height: y1 - y0}});
}
const text = page => page.locator(".hp-root").innerText();
const rootBox = page => page.locator(".hp-root").boundingBox();
const setFile = (page, content) => page.evaluate(([p, c]) => { if (c === null) delete window.__HP.files[p]; else window.__HP.files[p] = c; window.plugin.refresh(); }, [HEALTH_PATH, content]);
const centre = b => ({x: b.x + b.width / 2, y: b.y + b.height / 2});
const near = (a, b, tol = 2) => Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol;
const collapsed = page => page.evaluate(() => document.querySelector(".hp-root").classList.contains("hp-collapsed"));
// Hovers the circle and returns the hover card's visible text (empty while the card is hidden).
async function cardText(page) {
  const o = await page.locator(".hp-orb").boundingBox();
  await page.mouse.move(o.x + o.width / 2, o.y + o.height / 2);
  await page.waitForTimeout(200);
  return page.locator(".hp-card").innerText();
}
const orbInfo = page => page.evaluate(() => {
  const o = document.querySelector(".hp-orb"), b = o.querySelector(".hp-orb-badge"), cs = getComputedStyle(o);
  return {state: o.getAttribute("data-state"), ring: cs.borderTopColor, glow: cs.boxShadow, badge: b ? b.className.replace(/.*hp-orb-badge-/, "") : null, label: o.getAttribute("aria-label")};
});
const RING = {green: "63, 207, 142", amber: "243, 178, 62", red: "242, 86, 92", grey: "130, 141, 152"};
// Docks in the fake server header (harness.html): Invite button at x 336, header y 33 h 49. UsagePanel's slot is
// x 296 (its right edge 8 px left of the Invite button); HealthPanel takes x 256 next to it, or 296 when alone.
const DOCK_SOLO = {x: 296, y: 42}, DOCK_PAIR = {x: 256, y: 42};
const settle = page => page.waitForTimeout(250); // one-shot scale/fade (140 ms)
const metricState = (page, key) => page.evaluate(k => { const r = document.querySelector(".hp-mrow-" + k); return r ? (r.className.match(/hp-s-(\w+)/) || [])[1] : null; }, key);

async function main() {
  const video = process.argv.includes("--video");
  staticChecks();
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  try {
    if (!video) await tests(browser); else await demo(browser);
  } finally { await browser.close(); }
  if (video) encodeVideo();
  for (const r of results) console.log(r.filter(Boolean).join("  "));
  const fails = results.filter(r => r[0] === "FAIL").length;
  console.log(results.length + " checks, " + (fails ? fails + " FAILED" : "all passed"));
  process.exitCode = fails ? 1 : 0;
}

// Source-level rules from the brief: no HTML strings, no network, no backdrop-filter, no endless animation, CSS scoped.
function staticChecks() {
  const code = PLUGIN_SRC.replace(/const CSS = `[\s\S]*?`;/, "");
  const css = (PLUGIN_SRC.match(/const CSS = `([\s\S]*?)`;/) || [])[1] || "";
  check("source: no innerHTML / outerHTML / insertAdjacentHTML / document.write", !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
  check("source: no network APIs", !/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|https?:\/\/(?!www\.w3\.org)/.test(code));
  const requires = [...code.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1]);
  check("source: only require(fs) and require(path)", requires.length && requires.every(r => r === "fs" || r === "path"), requires.join(","));
  const bd = [...new Set([...code.matchAll(/BdApi\.([A-Za-z]+\.[A-Za-z]+)/g)].map(m => m[1]))].sort();
  check("source: only BdApi calls UsagePanel uses", bd.every(c => ["DOM.addStyle", "DOM.removeStyle", "Data.load", "Data.save", "Plugins.folder"].includes(c)), bd.join(","));
  check("css: no backdrop-filter, no infinite animation", !/backdrop-filter/.test(css) && !/infinite/.test(css));
  const ownCode = code.replace(/\/\* dk-dock v\d+ \*\/[\s\S]*?\/\* end dk-dock \*\//, "");
  check("source: requestAnimationFrame only for window resize (plus dk-dock relayout)", (ownCode.match(/requestAnimationFrame\(/g) || []).length === 1 && (code.match(/requestAnimationFrame\(/g) || []).length === 2);
  check("metadata header", /@name HealthPanel\b/.test(PLUGIN_SRC) && /@version 1\.3\.1\b/.test(PLUGIN_SRC));
  // every selector outside @keyframes is scoped under .hp-root
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const bad = [];
  let i = 0, depth = 0, inKeyframes = false, buf = "";
  while (i < clean.length) {
    const ch = clean[i++];
    if (ch === "{") {
      const sel = buf.trim(); buf = "";
      if (sel.startsWith("@keyframes")) { inKeyframes = true; depth++; continue; }
      if (sel.startsWith("@media")) { depth++; continue; }
      if (!inKeyframes) for (const s of sel.split(",")) if (!/^(html\[data-cv-nosidebar\] )?\.hp-root/.test(s.trim())) bad.push(s.trim());
      let d = 1; while (d && i < clean.length) { const c = clean[i++]; if (c === "{") d++; else if (c === "}") d--; }
    } else if (ch === "}") { depth--; inKeyframes = false; buf = ""; }
    else buf += ch;
  }
  check("css: every selector scoped under .hp-root", bad.length === 0, bad.join(" | "));
}

async function tests(browser) {
  // 1. healthy
  let {context, page, errors} = await open(browser, {data: variants.healthy});
  let t = await text(page);
  check("healthy: All good chip, no alert box", /All good/.test(t) && !(await page.locator(".hp-alerts").count()), t.split("\n").slice(0, 3).join(" | "));
  check("healthy: seven metric rows", (await page.locator(".hp-mrow").count()) === 7);
  check("healthy: values shown", /CPU\s*14\s*%/.test(t) && /Memory\s*59\s*%/.test(t) && /Battery\s*82\s*%/.test(t) && /5h 40m left/.test(t), t.replace(/\n/g, " | ").slice(0, 300));
  check("healthy: top apps by CPU, helpers grouped", /Discord\s*×7/.test(t) && (await page.locator(".hp-app").count()) === 5);
  check("no page errors", errors.length === 0, errors.join("; "));
  const tipCpu = await page.locator(".hp-mrow-cpu").getAttribute("title");
  check("CPU tooltip states thresholds", /warning from 70%, critical from 90%/.test(tipCpu), tipCpu);
  const tipDisk = await page.locator(".hp-mrow-disk").getAttribute("title");
  check("Disk tooltip states thresholds", /warning below 25 GB, critical below 10 GB/.test(tipDisk), tipDisk);
  const tipBat = await page.locator(".hp-mrow-battery").getAttribute("title");
  check("Battery tooltip states thresholds", /warning at 20% or less, critical at 10% or less/.test(tipBat), tipBat);
  const tipHeat = await page.locator(".hp-mrow-thermal").getAttribute("title");
  check("Heat tooltip states thresholds", /moderate = warning/.test(tipHeat) && /critical from 105°C/.test(tipHeat), tipHeat);
  const sparkTip = await page.locator(".hp-mrow-cpu .hp-spark title").textContent();
  check("spark tooltip explains the 30-min trend", /over the last 30 min/.test(sparkTip) && /Faint line: warning threshold 70%/.test(sparkTip), sparkTip);
  const defaultBox = await rootBox(page);
  check("default position: right-anchored left of UsagePanel's default spot", Math.abs(1600 - (defaultBox.x + defaultBox.width) - 366) <= 1 && Math.abs(defaultBox.y - 80) <= 1, JSON.stringify(defaultBox));
  check("refresh timer is 5 s", await page.evaluate(() => window.__intervals.some(i => i.ms === 5000)));
  await shot(page, "health-healthy");

  // re-reads: unchanged file -> no DOM mutations; one changed value -> only a handful
  const mutations = async fn => page.evaluate(async src => {
    const root = document.querySelector(".hp-root"); let n = 0;
    const mo = new MutationObserver(list => { n += list.length; });
    mo.observe(root, {subtree: true, childList: true, attributes: true, characterData: true});
    await (0, eval)(src)(); await new Promise(r => setTimeout(r, 30)); mo.disconnect(); return n;
  }, fn);
  const same = await mutations("() => window.plugin.refresh()");
  check("re-read of an unchanged file touches no DOM nodes", same === 0, String(same));
  const changed = clone(variants.healthy); changed.cpu.percent = 17.6;
  await page.evaluate(([p, c]) => { window.__HP.files[p] = c; }, [HEALTH_PATH, JSON.stringify(changed)]);
  await page.evaluate(() => { window.__hdr = document.querySelector(".hp-mrow-cpu"); window.__app = document.querySelector(".hp-app"); });
  const few = await mutations("() => window.plugin.refresh()");
  check("one changed value -> only a few DOM mutations", few > 0 && few <= 6, String(few));
  check("re-render keeps DOM nodes", await page.evaluate(() => window.__hdr === document.querySelector(".hp-mrow-cpu") && window.__app === document.querySelector(".hp-app")));
  await page.evaluate(() => window.__advance(25000));
  const aged = await mutations("() => window.plugin.refresh()");
  check("age text updates (bucketed) without rebuilding", aged >= 1 && aged <= 3 && /Updated [2-5]0 s ago/.test(await text(page)), aged + " " + (await text(page)).slice(-40));
  await page.evaluate(() => window.__advance(-25000));
  // hidden window: the timer skips the read
  const reads = await page.evaluate(() => {
    const before = window.__reads;
    Object.defineProperty(document, "hidden", {configurable: true, get: () => true});
    window.__intervals.find(i => i.ms === 5000).fn();
    const hiddenReads = window.__reads - before;
    delete document.hidden;
    window.__intervals.find(i => i.ms === 5000).fn();
    return [hiddenReads, window.__reads - before];
  });
  check("timer skips reading while Discord is hidden, reads when visible", reads[0] === 0 && reads[1] === 1, JSON.stringify(reads));

  // details: click CPU, keyboard on Memory and Battery
  await page.locator(".hp-mrow-cpu").click();
  t = await text(page);
  check("click CPU row shows details (P/E cores, load)", /Performance cores\s*12%\s*of 6/.test(t) && /Efficiency cores/.test(t) && /Load average/.test(t), t.replace(/\n/g, " | ").slice(0, 400));
  await page.locator(".hp-mrow-memory").focus(); await page.keyboard.press("Enter");
  await page.locator(".hp-mrow-battery").focus(); await page.keyboard.press(" ");
  t = await text(page);
  check("Enter / Space open Memory and Battery details", /Swap used/.test(t) && /Cycles\s*120 of 1000 rated/.test(t) && /max capacity 95%/.test(t), t.replace(/\n/g, " | ").slice(0, 500));
  check("details state saved", await page.evaluate(() => { const f = window.__store.HealthPanel.state.folds; return f["m:cpu"] === false && f["m:memory"] === false; }));
  await shot(page, "health-healthy-details");
  for (const k of ["cpu", "memory", "battery"]) await page.locator(".hp-mrow-" + k).click();
  // top apps tab
  await page.locator(".hp-seg-btn", {hasText: "Memory"}).click();
  const firstApp = await page.locator(".hp-app .hp-app-n").first().innerText();
  check("Top apps Memory tab sorts by memory", firstApp === "Safari" && /2\.2 GB/.test(await page.locator(".hp-app").first().innerText()), firstApp);
  check("tab saved", await page.evaluate(() => window.__store.HealthPanel.state.tab === "mem"));
  await page.locator(".hp-seg-btn", {hasText: "CPU"}).click();
  // Escape collapses into the circle docked in the server header
  const panelBefore = await rootBox(page);
  await page.locator(".hp-mrow-cpu").focus();
  await page.keyboard.press("Escape");
  check("Escape collapses", await collapsed(page));
  check("Escape moves focus to the circle", await page.evaluate(() => document.activeElement === document.querySelector(".hp-orb")));
  t = await cardText(page);
  check("card shows CPU, MEM, TEMP, BAT", /CPU\s*18%/.test(t) && /MEM\s*59%/.test(t) && /TEMP\s*49°/.test(t) && /BAT\s*82%/.test(t) && /All good/.test(t), t.replace(/\n/g, " | "));
  check("card hides disk and GPU while they are fine", !/DISK|GPU/.test(t));
  const cb = await rootBox(page);
  check("collapsed circle docks in the server header (alone: the rightmost slot)", near(cb, DOCK_SOLO, 1) && Math.abs(cb.width - 32) <= 0.5, JSON.stringify(cb));
  await shot(page, "health-healthy-collapsed");
  await page.locator(".hp-orb").click(); await settle(page);
  const pa = await rootBox(page);
  check("clicking the circle expands at the panel's own position and size", !(await collapsed(page)) && near(pa, panelBefore, 1) && Math.abs(pa.width - panelBefore.width) <= 1, JSON.stringify({panelBefore, pa}));
  // drag + clamp
  const hb = await page.locator(".hp-header").boundingBox();
  await page.mouse.move(hb.x + 30, hb.y + 10); await page.mouse.down();
  await page.mouse.move(hb.x - 600, hb.y + 300, {steps: 6}); await page.mouse.move(-400, 2000, {steps: 6}); await page.mouse.up();
  let b = await rootBox(page);
  check("drag clamps inside window", b.x >= 8 - 0.5 && b.y >= 8 - 0.5 && b.y + b.height <= 900 - 8 + 1, JSON.stringify(b));
  const stLeft = await page.evaluate(() => window.__store.HealthPanel.state);
  check("drag to the left half anchors left", stLeft.x === 8 && stLeft.right === null, JSON.stringify(stLeft));
  await page.mouse.move(b.x + 30, b.y + 10); await page.mouse.down();
  await page.mouse.move(1500, 140, {steps: 8}); await page.mouse.up();
  b = await rootBox(page);
  const st = await page.evaluate(() => window.__store.HealthPanel.state);
  check("drag near the right edge anchors right (clamped)", st.right === 8 && st.x === null, JSON.stringify(st));
  await page.setViewportSize({width: 1000, height: 600}); await page.waitForTimeout(120);
  const b2 = await rootBox(page);
  check("window shrink: panel re-clamped and stays right-anchored", b2.x + b2.width <= 1000 - 8 + 1 && b2.y + b2.height <= 600 - 8 + 1 && Math.abs((1000 - b2.x - b2.width) - 8) <= 1, JSON.stringify(b2));
  await page.setViewportSize({width: 1000, height: 380}); await page.waitForTimeout(120);
  const b3 = await rootBox(page);
  check("short window: panel fits and its body scrolls", b3.y >= 8 - 0.5 && b3.y + b3.height <= 380 - 8 + 1 &&
    await page.evaluate(() => { const x = document.querySelector(".hp-body"); return x.scrollHeight > x.clientHeight; }), JSON.stringify(b3));
  await page.setViewportSize({width: 1600, height: 900}); await page.waitForTimeout(120);
  // keyboard move
  await page.locator(".hp-header").focus();
  const kb0 = await rootBox(page);
  await page.keyboard.press("ArrowLeft"); await page.keyboard.press("Shift+ArrowDown");
  const kb1 = await rootBox(page);
  check("arrow keys move the focused header", Math.round(kb0.x - kb1.x) === 16 && Math.round(kb1.y - kb0.y) === 64, JSON.stringify([kb0, kb1]));
  // resize grip
  const g = await page.locator(".hp-grip").boundingBox();
  const before = await rootBox(page);
  await page.mouse.move(g.x + 7, g.y + 7); await page.mouse.down();
  await page.mouse.move(g.x + 7 + 80, g.y + 7 - 200, {steps: 6}); await page.mouse.up();
  const after = await rootBox(page);
  check("grip resizes width and height", after.width > before.width + 70 && after.height < before.height - 150, JSON.stringify({before, after}));
  check("resized panel: rows do not overflow", await page.evaluate(() => [...document.querySelectorAll(".hp-mrow, .hp-app")].every(r => r.scrollWidth <= r.clientWidth + 1)));
  await shot(page, "health-resized");
  await page.locator(".hp-grip").dblclick();
  const reset = await rootBox(page);
  check("double-click grip resets size", Math.abs(reset.width - 330) <= 1, JSON.stringify(reset));
  const saved = await page.evaluate(() => window.__store.HealthPanel.state);
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.healthy, state: Object.assign({}, saved, {collapsed: true})}));
  check("state restored from BdApi.Data (collapsed)", await page.evaluate(() => document.querySelector(".hp-root").classList.contains("hp-collapsed")));
  await context.close();

  // 2. CPU pegged
  ({context, page, errors} = await open(browser, {data: variants.cpu}));
  t = await text(page);
  check("CPU pegged: CPU critical, chip + alert name the app", (await metricState(page, "cpu")) === "crit" && /CPU 9\d% for the last minute · Xcode ×16 at 960%/.test(t), t.split("\n").slice(0, 6).join(" | "));
  check("CPU pegged: heat warning (93°C) also listed", (await metricState(page, "thermal")) === "warn" && /Chip at 93°C/.test(t));
  check("CPU pegged: critical listed before warning", /CPU 9\d%[\s\S]*Chip at 93°C/.test(t));
  check("CPU pegged: culprit named once in the alert box", ((await page.locator(".hp-alerts").innerText()).match(/Xcode ×16 at/g) || []).length === 1);
  check("network rates fit their row (not clipped)", await page.evaluate(() => { const n = document.querySelector(".hp-net"); return n.scrollWidth <= n.clientWidth + 1; }) && /↓|48\.2 KB\/s/.test(await page.locator(".hp-net").innerText()));
  check("CPU pegged: accent line turns red", await page.evaluate(() => document.querySelector(".hp-root").classList.contains("hp-has-crit")));
  const appTip = await page.locator(".hp-app").first().getAttribute("title");
  check("app tooltip explains cores and grouping", /16 processes added together/.test(appTip) && /≈9\.6 of 12 cores/.test(appTip), appTip);
  check("charging battery shows time to full", /full in 48m/.test(t));
  await shot(page, "health-cpu-pegged");
  await page.locator(".hp-toggle").click();
  let oi = await orbInfo(page);
  check("CPU pegged circle: red ring + glow, square badge, label names cause", oi.state === "crit" && oi.ring.includes(RING.red) && oi.glow.includes(RING.red) && oi.badge === "red" &&
    /^Health: critical, CPU 9\d% for the last minute \(Xcode ×16 at 960%\); warning, Chip at 93°C\. CPU 96%, MEM 59%, TEMP 93°, BAT 64%\. Expand panel$/.test(oi.label), JSON.stringify(oi));
  t = await cardText(page);
  check("CPU pegged card: cause line", /CPU 9\d% for the last minute · Xcode ×16/.test(t), t.replace(/\n/g, " | "));
  await shot(page, "health-cpu-pegged-collapsed");
  await context.close();

  // 3. memory pressure critical
  ({context, page, errors} = await open(browser, {data: variants.memory, state: {tab: "mem", folds: {"m:memory": false}}}));
  t = await text(page);
  check("memory critical: state + cause", (await metricState(page, "memory")) === "crit" && /Memory pressure critical · Xcode ×16 holds 16\.0 GB/.test(t), t.split("\n").slice(0, 5).join(" | "));
  check("memory critical: swap traffic in details", /Swap traffic\s*in 12\.4 MB\/s · out 48\.2 MB\/s/.test(t));
  check("memory bar coloured by pressure", await page.locator(".hp-mrow-memory .hp-fill.hp-crit").count() === 1);
  await shot(page, "health-memory-critical");
  await page.locator(".hp-toggle").click();
  oi = await orbInfo(page);
  check("memory critical circle: red", oi.state === "crit" && oi.ring.includes(RING.red) && /Memory pressure critical/.test(oi.label), JSON.stringify(oi));
  await cardText(page);
  await shot(page, "health-memory-critical-collapsed");
  await context.close();

  // 4. disk nearly full
  ({context, page, errors} = await open(browser, {data: variants.disk}));
  t = await text(page);
  check("disk: critical with free space in alert", (await metricState(page, "disk")) === "crit" && /Disk 6\.2 GB free · of 500 GB/.test(t));
  await page.locator(".hp-toggle").click();
  t = await cardText(page);
  check("disk card: DISK cell appears when low", /DISK\s*6\.2G/.test(t), t.replace(/\n/g, " | "));
  await page.locator(".hp-orb").click();
  await shot(page, "health-disk-full");
  await context.close();

  // 5. battery low and discharging
  ({context, page, errors} = await open(browser, {data: variants.battery}));
  t = await text(page);
  check("battery low: critical, minutes left", (await metricState(page, "battery")) === "crit" && /Battery 8% · about 22m left/.test(t), t.split("\n").slice(0, 5).join(" | "));
  await shot(page, "health-battery-low");
  await page.locator(".hp-toggle").click();
  t = await cardText(page);
  check("battery low card", /BAT\s*8%/.test(t) && /Battery 8%/.test(t), t.replace(/\n/g, " | "));
  await shot(page, "health-battery-low-collapsed");
  await context.close();

  // 6. on AC, full
  ({context, page, errors} = await open(browser, {data: variants.ac, state: {folds: {"m:battery": false}}}));
  t = await text(page);
  check("on AC full: OK, 'AC · full', adapter in details", (await metricState(page, "battery")) === "ok" && /AC · full/.test(t) && /18\.6 W from a 96 W adapter/.test(t), t.replace(/\n/g, " | ").slice(0, 400));
  await shot(page, "health-ac-full");
  await page.locator(".hp-toggle").click();
  check("on AC card shows plug icon", await page.locator(".hp-card .hp-cell .hp-icon-plug").count() === 1);
  await context.close();

  // 7. stale
  ({context, page, errors} = await open(browser, {data: variants.stale}));
  t = await text(page);
  check("stale: clock chip + banner", (await page.locator(".hp-stale-chip").count()) === 1 && /Data is 6 min old/.test(t), t.split("\n").slice(0, 4).join(" | "));
  await shot(page, "health-stale");
  await page.locator(".hp-toggle").click();
  oi = await orbInfo(page);
  check("stale circle: grey ring, clock badge, age in label", oi.state === "stale" && oi.ring.includes(RING.grey) && oi.badge === "stale" && /Data is 6 min old\./.test(oi.label), JSON.stringify(oi));
  check("stale card says how old", /Data is 6 min old/.test(await cardText(page)));
  await shot(page, "health-stale-collapsed");
  await context.close();

  // 8. missing file, appears, vanishes, malformed after good
  ({context, page, errors} = await open(browser, {}));
  t = await text(page);
  check("missing file: empty state with path", /Waiting for health\.json/.test(t) && /\/BD\/usage-panel\/health\.json/.test(t));
  check("missing file: no errors", errors.length === 0, errors.join("; "));
  await shot(page, "health-missing-file");
  await page.locator(".hp-toggle").click();
  oi = await orbInfo(page);
  check("missing file circle: grey ring, ring badge, label says no data", oi.state === "none" && oi.ring.includes(RING.grey) && oi.badge === "grey" && oi.label === "Health: no data yet. Expand panel", JSON.stringify(oi));
  await page.locator(".hp-orb").click();
  await setFile(page, JSON.stringify(variants.healthy));
  check("file appears -> data shown", /All good/.test(await text(page)));
  await setFile(page, null);
  t = await text(page);
  check("file vanishes -> last good data + banner", /could not be read; showing the last good data/.test(t) && /All good/.test(t));
  await shot(page, "health-file-vanished");
  await setFile(page, MALFORMED);
  check("malformed after good -> banner", /not valid JSON; showing the last good/.test(await text(page)));
  await context.close();

  // 9. malformed from the start, and valid JSON that is not a health file
  ({context, page, errors} = await open(browser, {text: MALFORMED}));
  t = await text(page);
  check("malformed: message, no crash", /not valid JSON/.test(t) && /bad file/.test(t) && errors.length === 0, errors.join("; "));
  await shot(page, "health-malformed");
  await setFile(page, usageSample);
  check("wrong JSON shape treated as invalid", /not valid JSON/.test(await text(page)) && errors.length === 0);
  await context.close();

  // 10. metrics unavailable
  ({context, page, errors} = await open(browser, {data: variants.unavailable, state: {folds: {"m:thermal": false}}}));
  t = await text(page);
  check("unavailable: rows say unavailable, verdict still OK", (await page.locator(".hp-na").count()) === 2 && /All good/.test(t) && errors.length === 0, t.replace(/\n/g, " | ").slice(0, 300));
  const tipNa = await page.locator(".hp-mrow-thermal").getAttribute("title");
  check("unavailable: reason in tooltip and details", /both unavailable/.test(tipNa) && /Reason\s*thermal pressure and temperature sensors/.test(t), tipNa);
  check("unavailable: ring shape", await page.locator(".hp-mrow-thermal .hp-dot.hp-none").count() === 1);
  await shot(page, "health-unavailable");
  await page.locator(".hp-toggle").click();
  check("unavailable card: TEMP shows a dash", /TEMP\s*–/.test(await cardText(page)));
  await context.close();

  // 11. first run (one history point, no rates yet), long names, gaps
  ({context, page, errors} = await open(browser, {data: variants.firstrun}));
  check("first run: empty sparklines explain why", /Not enough history/.test(await page.locator(".hp-mrow-cpu .hp-spark title").textContent()) && errors.length === 0);
  check("first run: app tooltip marks ps estimate", /ps running average/.test(await page.locator(".hp-app").first().getAttribute("title")));
  await shot(page, "health-first-run");
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.longnames}));
  check("long app names are cut with an ellipsis, rows do not overflow", await page.evaluate(() => [...document.querySelectorAll(".hp-app")].every(r => r.scrollWidth <= r.clientWidth + 1) &&
    getComputedStyle(document.querySelector(".hp-app-n")).textOverflow === "ellipsis"));
  await shot(page, "health-long-names");
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.gaps}));
  const segs = await page.locator(".hp-mrow-cpu .hp-spark-line").count();
  check("sleep gap breaks the sparkline instead of bridging it", segs === 2 && /gaps in the data/.test(await page.locator(".hp-mrow-cpu .hp-spark title").textContent()), String(segs));
  await context.close();
  { const short = clone(variants.healthy); const keep = short.history.t.length - 8; // two minutes after install
    for (const k of Object.keys(short.history)) short.history[k] = short.history[k].slice(keep);
    ({context, page, errors} = await open(browser, {data: short}));
    const firstX = await page.evaluate(() => Number(document.querySelector(".hp-mrow-cpu .hp-spark-line").getAttribute("points").split(",")[0]));
    const tip = await page.locator(".hp-mrow-cpu .hp-spark title").textContent();
    check("short history fills the sparkline width (time axis = history held)", firstX < 2 && /over the last 2 min/.test(tip), firstX + " " + tip);
    await context.close(); }

  // 12. both panels together: default positions do not overlap
  for (const vp of [{width: 1600, height: 900}, {width: 2560, height: 1440}, {width: 1100, height: 800}]) {
    ({context, page, errors} = await open(browser, {data: variants.cpu, withUsage: true, viewport: vp}));
    await page.waitForSelector(".up-root .up-header");
    const h = await rootBox(page), u = await page.locator(".up-root").boundingBox();
    const overlap = !(h.x + h.width <= u.x || u.x + u.width <= h.x || h.y + h.height <= u.y || u.y + u.height <= h.y);
    check("both panels at " + vp.width + "x" + vp.height + ": defaults do not overlap, no errors", !overlap && errors.length === 0, JSON.stringify({h, u, errors}));
    if (vp.width === 1600) await shot(page, "health-with-usage", {selector: ".hp-root, .up-root", pad: 16});
    await context.close();
  }

  // 13. theme accent + reduced motion
  ({context, page, errors} = await open(browser, {data: variants.healthy, reducedMotion: "reduce"}));
  const accent0 = await page.evaluate(() => getComputedStyle(document.querySelector(".hp-icon-pulse")).stroke);
  await page.evaluate(() => document.documentElement.style.setProperty("--main-color", "#e07a3f"));
  const accent1 = await page.evaluate(() => getComputedStyle(document.querySelector(".hp-icon-pulse")).stroke);
  check("accent follows the theme's --main-color", accent0 !== accent1, accent0 + " -> " + accent1);
  const dur = await page.evaluate(() => getComputedStyle(document.querySelector(".hp-fill")).transitionDuration);
  check("prefers-reduced-motion turns transitions off", dur === "0s", dur);
  const anims = await page.evaluate(() => document.getAnimations().filter(a => a.effect && a.effect.getTiming().iterations === Infinity).length);
  check("no endless animations running", anims === 0, String(anims));
  await context.close();

  // 14. live data from the real collector (opt-in via CHECK_LIVE=1 or when dev-out/health.json is present)
  if (live) {
    const gen = Date.parse(JSON.parse(live).generated_at);
    ({context, page, errors} = await open(browser, {text: live, now: gen + 4000}));
    t = await text(page);
    check("live collector output renders without errors", errors.length === 0 && (await page.locator(".hp-mrow").count()) === 7, errors.join("; "));
    await shot(page, "health-live");
    await page.locator(".hp-toggle").click();
    await shot(page, "health-live-collapsed");
    await context.close();
  } else if (process.env.CHECK_LIVE === "1") {
    check("live collector output present", false, LIVE_FILE + " missing; run health-export.py --out " + LIVE_FILE);
  }

  // 15. the collapsed circle
  await circleTests(browser);

  // 15b. attached dock mode
  await dockTests(browser);

  // 16. stop() cleans up
  ({context, page, errors} = await open(browser, {data: variants.healthy}));
  const left = await page.evaluate(() => { window.plugin.stop(); return document.querySelectorAll(".hp-root, #bd-style-HealthPanel").length; });
  check("stop() removes panel and style", left === 0);
  // 17. #3: enabled again on the same instance with the same data (and with no data at all) → drawn again, not an empty box
  const again = await page.evaluate(() => { window.plugin.start(); const r = document.querySelector(".hp-root"); return {kids: r.children.length, text: r.innerText.length}; });
  await setFile(page, null);
  const missing = await page.evaluate(() => { window.plugin.stop(); window.plugin.start(); const r = document.querySelector(".hp-root"); return {kids: r.children.length, text: r.innerText.length}; });
  check("#3 stop() then start() on the same instance draws the panel again (same data, and no data file)", again.kids > 0 && again.text > 0 && missing.kids > 0 && missing.text > 0, JSON.stringify({again, missing}));
  // 18. #12: start() twice → one panel; stop() → none, timers cleared
  const twice = await page.evaluate(() => { window.plugin.start(); const n = document.querySelectorAll(".hp-root").length; window.plugin.stop(); return {n, left: document.querySelectorAll(".hp-root, #bd-style-HealthPanel").length, observer: !!window.plugin.barObserver}; });
  check("#12 start() twice: one panel; stop(): nothing left (panel, style, sidebar observer)", twice.n === 1 && twice.left === 0 && !twice.observer, JSON.stringify(twice));
  check("no page errors (restart)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function circleTests(browser) {
  // alone on the page: docked geometry, size, roundness, green ring, label
  let {context, page, errors} = await open(browser, {data: variants.healthy, state: {collapsed: true}});
  let o = await page.locator(".hp-orb").boundingBox(), r = await rootBox(page);
  const geo = await page.evaluate(() => { const b = s => document.querySelector(s).getBoundingClientRect().toJSON(); return {hdr: b("header[class*=header_]"), inv: b("[class*=inviteButton_]")}; });
  const shape = await page.evaluate(() => ({radius: getComputedStyle(document.querySelector(".hp-orb")).borderTopLeftRadius, position: getComputedStyle(document.querySelector(".hp-root")).position, parent: document.querySelector(".hp-root").parentNode === document.body,
    visible: [...document.querySelector(".hp-root").children].filter(n => getComputedStyle(n).visibility === "visible").map(n => n.className)}));
  check("docked: 32 px round circle, root is its box, fixed child of body", Math.abs(o.width - 32) <= 0.5 && Math.abs(o.height - 32) <= 0.5 && (shape.radius === "50%" || parseFloat(shape.radius) >= 16) && near(o, r, 0.5) && shape.position === "fixed" && shape.parent,
    JSON.stringify({o, r, shape}));
  check("alone: right edge 8 px left of the Invite button, centred on the header (±1 px)", Math.abs(o.x + o.width - (geo.inv.x - 8)) <= 1 && Math.abs(o.y + o.height / 2 - (geo.hdr.y + geo.hdr.height / 2)) <= 1,
    JSON.stringify({o, geo}));
  check("docked at rest: only the round button is visible (card hidden)", shape.visible.length === 1 && /hp-orb/.test(shape.visible[0]), JSON.stringify(shape.visible));
  check("circle holds only the panel icon (pulse), centred, about 15 px", await page.evaluate(() => {
    const o = document.querySelector(".hp-orb"), i = o.querySelector("svg.hp-icon-pulse"), ob = o.getBoundingClientRect(), ib = i.getBoundingClientRect();
    return o.querySelectorAll("svg").length === 1 && Math.abs(ib.width - 15) < 1 && Math.abs((ib.x + ib.width / 2) - (ob.x + ob.width / 2)) < 1 && Math.abs((ib.y + ib.height / 2) - (ob.y + ob.height / 2)) < 1 && !o.textContent.trim(); }));
  let oi = await orbInfo(page);
  check("healthy: green ring + glow, no badge, accurate aria-label", oi.state === "ok" && oi.ring.includes(RING.green) && oi.glow.includes(RING.green) && oi.badge === null &&
    oi.label === "Health: all good. CPU 14%, MEM 59%, TEMP 49°, BAT 82%. Expand panel", JSON.stringify(oi));
  check("circle: no endless or idle animation", await page.evaluate(() => new Promise(res => setTimeout(() => res(document.getAnimations().length === 0), 300))));
  await shot(page, "health-dock-ok");
  // re-reads while collapsed: unchanged -> no DOM writes; changed -> card stays open on the same nodes
  const mutations = async fn => page.evaluate(async src => {
    const root = document.querySelector(".hp-root"); let n = 0;
    const mo = new MutationObserver(list => { n += list.length; });
    mo.observe(root, {subtree: true, childList: true, attributes: true, characterData: true});
    await (0, eval)(src)(); await new Promise(r => setTimeout(r, 30)); mo.disconnect(); return n;
  }, fn);
  let t = await cardText(page);
  let c = await page.locator(".hp-card").boundingBox();
  check("hover card: All good + CPU/MEM/TEMP/BAT", /Health/.test(t) && /All good/.test(t) && /CPU\s*14%/.test(t) && /MEM\s*59%/.test(t) && /TEMP\s*49°/.test(t) && /BAT\s*82%/.test(t), t.replace(/\n/g, " | "));
  check("hover card opens below the circle, inside the window", c.y >= o.y + o.height + 4 && c.x >= 8 && c.x + c.width <= 1600 - 8 && c.y + c.height <= 900 - 8, JSON.stringify({c, o}));
  check("hover card ignores the pointer", await page.evaluate(() => getComputedStyle(document.querySelector(".hp-card")).pointerEvents === "none"));
  const same = await mutations("() => window.plugin.refresh()");
  const polled = await mutations("() => window.plugin.watchDock()");
  check("collapsed: re-read of an unchanged file and the dock poll touch no DOM nodes", same === 0 && polled === 0, JSON.stringify({same, polled}));
  await page.evaluate(() => { window.__orb = document.querySelector(".hp-orb"); window.__card = document.querySelector(".hp-card"); });
  const changed = clone(variants.healthy); changed.cpu.percent = 31.2;
  await page.evaluate(([p, c]) => { window.__HP.files[p] = c; }, [HEALTH_PATH, JSON.stringify(changed)]);
  const few = await mutations("() => window.plugin.refresh()");
  const kept = await page.evaluate(() => ({same: window.__orb === document.querySelector(".hp-orb") && window.__card === document.querySelector(".hp-card"),
    open: getComputedStyle(document.querySelector(".hp-card")).opacity === "1", text: document.querySelector(".hp-card").innerText, anims: document.getAnimations().length}));
  check("refresh keeps the circle and open card (same nodes, still shown, no replay, few writes)", kept.same && kept.open && /CPU\s*31%/.test(kept.text) && kept.anims === 0 && few > 0 && few <= 8, JSON.stringify({few, kept}));
  // not draggable
  const st0 = await page.evaluate(() => JSON.stringify(window.plugin.state));
  const oc = centre(o);
  await page.mouse.move(oc.x, oc.y); await page.mouse.down();
  await page.mouse.move(oc.x + 300, oc.y + 250, {steps: 8}); await page.mouse.up(); await page.waitForTimeout(100);
  const od = await page.locator(".hp-orb").boundingBox();
  check("docked circle is not draggable", await collapsed(page) && near(od, o, 0.5) && st0 === await page.evaluate(() => JSON.stringify(window.plugin.state)), JSON.stringify({o, od}));
  // click opens the panel at its own saved spot (default: right 366, y 80); collapse returns to the dock
  await page.locator(".hp-orb").click(); await settle(page);
  let p = await rootBox(page);
  check("click expands at the panel's saved position, not at the dock", !(await collapsed(page)) && Math.abs(1600 - (p.x + p.width) - 366) <= 1 && Math.abs(p.y - 80) <= 1, JSON.stringify(p));
  await shot(page, "health-dock-expanded");
  const dock0 = await page.evaluate(() => JSON.stringify(window.plugin.state.dock));
  const hb = await page.locator(".hp-header").boundingBox();
  await page.mouse.move(hb.x + 30, hb.y + 10); await page.mouse.down();
  await page.mouse.move(640, 360, {steps: 8}); await page.mouse.up();
  const pd = await rootBox(page);
  await page.locator(".hp-toggle").click(); await settle(page);
  const oBack = await page.locator(".hp-orb").boundingBox();
  check("collapse returns to the dock; dragging the panel did not move the dock", near(oBack, DOCK_SOLO, 1) && dock0 === await page.evaluate(() => JSON.stringify(window.plugin.state.dock)), JSON.stringify({oBack, dock0}));
  await page.locator(".hp-orb").click(); await settle(page);
  p = await rootBox(page);
  check("expand again opens exactly where the panel was dragged", near(p, pd, 1), JSON.stringify({pd, p}));
  await page.locator(".hp-toggle").click(); await settle(page);
  await page.locator(".hp-orb").dblclick(); await settle(page);
  check("double-click on the circle leaves it expanded", !(await collapsed(page)));
  await page.locator(".hp-toggle").click();
  await page.locator(".hp-orb").focus();
  await page.keyboard.press("Enter");
  const k1 = await page.evaluate(() => ({c: document.querySelector(".hp-root").classList.contains("hp-collapsed"), f: document.activeElement.className}));
  await page.keyboard.press("Escape");
  const k2 = await page.evaluate(() => ({c: document.querySelector(".hp-root").classList.contains("hp-collapsed"), f: document.activeElement.className}));
  await page.keyboard.press("Tab"); await page.keyboard.press("Shift+Tab");
  const kc = await page.evaluate(() => getComputedStyle(document.querySelector(".hp-card")).visibility);
  await page.keyboard.press(" ");
  const k3 = await page.evaluate(() => document.querySelector(".hp-root").classList.contains("hp-collapsed"));
  check("keyboard: Enter expands (focus to chevron), Esc collapses (focus to circle), Space expands", !k1.c && /hp-toggle/.test(k1.f) && k2.c && /hp-orb/.test(k2.f) && !k3, JSON.stringify({k1, k2, k3}));
  check("keyboard focus on the circle shows the card", kc === "visible", kc);
  await page.waitForTimeout(600);
  await page.locator(".hp-header .hp-title").dblclick(); await settle(page);
  const dh = await collapsed(page);
  await page.locator(".hp-orb").click(); await page.waitForTimeout(600);
  await page.locator(".hp-toggle").dblclick(); await settle(page);
  check("header double-click still collapses; double-clicking the chevron stays collapsed", dh && await collapsed(page));
  // UsagePanel's root appears (faked with an empty div): HealthPanel moves to the slot 8 px left of it
  await page.evaluate(() => { const d = document.createElement("div"); d.className = "up-root"; d.id = "fake-up"; document.body.appendChild(d); });
  await page.waitForTimeout(1200);
  o = await page.locator(".hp-orb").boundingBox();
  check("other plugin present (fake .up-root): HealthPanel takes the slot left of UsagePanel's", near(o, DOCK_PAIR, 1), JSON.stringify(o));
  await page.evaluate(() => document.getElementById("fake-up").remove());
  await page.waitForTimeout(1200);
  o = await page.locator(".hp-orb").boundingBox();
  check("other plugin gone: HealthPanel takes the rightmost slot again", near(o, DOCK_SOLO, 1), JSON.stringify(o));
  // ControlsPanel's root (faked) sits left of Health in the server header, so Health's header slot does not move;
  // with the sidebar hidden (title bar row: Controls, Health, Usage from x 180) Health moves one 30 px slot right.
  await page.evaluate(() => { const d = document.createElement("div"); d.className = "dc-root"; d.id = "fake-dc"; document.body.appendChild(d); });
  await page.waitForTimeout(1200);
  o = await page.locator(".hp-orb").boundingBox();
  check("ControlsPanel present (fake .dc-root): Health's header slot unchanged", near(o, DOCK_SOLO, 1), JSON.stringify(o));
  await page.evaluate(() => document.documentElement.setAttribute("data-cv-nosidebar", ""));
  await page.waitForTimeout(1200);
  const barWith = await page.evaluate(() => ({x: parseFloat(document.querySelector(".hp-root").style.left), y: parseFloat(document.querySelector(".hp-root").style.top)}));
  await page.evaluate(() => document.getElementById("fake-dc").remove());
  await page.waitForTimeout(1200);
  const barAlone = await page.evaluate(() => ({x: parseFloat(document.querySelector(".hp-root").style.left), y: parseFloat(document.querySelector(".hp-root").style.top)}));
  await page.evaluate(() => document.documentElement.removeAttribute("data-cv-nosidebar"));
  await page.waitForTimeout(1200);
  check("sidebar hidden: title bar x 180 alone, x 210 after ControlsPanel, y 4", barAlone.x === 180 && barWith.x === 210 && barAlone.y === 4 && barWith.y === 4, JSON.stringify({barAlone, barWith}));
  check("no page errors (circle)", errors.length === 0, errors.join("; "));
  await context.close();

  // warning ring + badge; tracking: sidebar resize, window resize, header gone and back
  ({context, page, errors} = await open(browser, {data: variants.warn, state: {collapsed: true}}));
  oi = await orbInfo(page);
  check("warning: amber ring, triangle badge, label names it", oi.state === "warn" && oi.ring.includes(RING.amber) && oi.badge === "amber" &&
    oi.label === "Health: warning, Disk 18.0 GB free (of 500 GB). CPU 14%, MEM 59%, TEMP 49°, BAT 82%, DISK 18.0G. Expand panel", JSON.stringify(oi));
  check("badge sits on the circle's top-right edge", await page.evaluate(() => {
    const ob = document.querySelector(".hp-orb").getBoundingClientRect(), bb = document.querySelector(".hp-orb-badge").getBoundingClientRect();
    const dx = bb.x + bb.width / 2 - (ob.x + 16), dy = bb.y + bb.height / 2 - (ob.y + 16), d = Math.hypot(dx, dy);
    return dx > 0 && dy < 0 && d > 11 && d < 20; }));
  await shot(page, "health-dock-warn");
  const inviteX = () => page.evaluate(() => { const i = document.querySelector("[class*=inviteButton_]"); return i ? i.getBoundingClientRect().x : null; });
  await page.evaluate(() => window.setSidebarWidth(520)); await page.waitForTimeout(150);
  o = await page.locator(".hp-orb").boundingBox();
  check("follows a sidebar resize (ResizeObserver)", Math.abs(o.x + 32 - ((await inviteX()) - 8)) <= 1 && Math.abs(o.x - 442) <= 1, JSON.stringify(o));
  await page.evaluate(() => window.setSidebarWidth(null));
  await page.setViewportSize({width: 760, height: 520}); await page.waitForTimeout(150); // sidebar min(374px, 40vw) = 304
  o = await page.locator(".hp-orb").boundingBox();
  check("follows a window resize", Math.abs(o.x + 32 - ((await inviteX()) - 8)) <= 1 && Math.abs(o.x - 226) <= 1 && Math.abs(o.y - 42) <= 1, JSON.stringify(o));
  t = await cardText(page); c = await page.locator(".hp-card").boundingBox();
  check("small window: card below the circle and inside the window", c.y >= o.y + o.height + 4 && c.x >= 8 && c.x + c.width <= 760 - 8 && c.y + c.height <= 520 - 8 && /Disk 18\.0 GB free/.test(t), JSON.stringify({o, c}));
  await page.mouse.move(600, 450);
  await page.waitForTimeout(1200);
  const savedDock = await page.evaluate(() => window.__store.HealthPanel.state.dock);
  check("dock spot remembered in saved state", savedDock && savedDock.x === 226 && savedDock.y === 42, JSON.stringify(savedDock));
  await page.evaluate(() => { window.fakeHeader(false); window.setSidebarWidth(600); });
  await page.waitForTimeout(1200);
  o = await page.locator(".hp-orb").boundingBox();
  check("header gone (DMs): circle stays at the last known dock", near(o, {x: 226, y: 42}, 0.5), JSON.stringify(o));
  await page.evaluate(() => window.fakeHeader(true));
  await page.waitForTimeout(1200);
  o = await page.locator(".hp-orb").boundingBox();
  check("header back: circle re-docks within a second (new sidebar width)", Math.abs(o.x + 32 - ((await inviteX()) - 8)) <= 1 && Math.abs(o.x - 522) <= 1, JSON.stringify(o));
  check("no page errors (tracking)", errors.length === 0, errors.join("; "));
  await context.close();
  // no Invite button; no header with and without a saved dock
  ({context, page, errors} = await open(browser, {data: variants.healthy, state: {collapsed: true}, invite: false}));
  o = await page.locator(".hp-orb").boundingBox();
  check("no Invite button: right edge 8 px inside the header", Math.abs(o.x + 32 - (374 - 8)) <= 1 && Math.abs(o.y - 42) <= 1, JSON.stringify(o));
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.healthy, state: {collapsed: true}, header: false}));
  o = await page.locator(".hp-orb").boundingBox();
  check("no header, no saved dock, alone: default 296, 41", near(o, {x: 296, y: 41}, 0.5), JSON.stringify(o));
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.healthy, state: {collapsed: true, dock: {x: 120, y: 64}}, header: false}));
  o = await page.locator(".hp-orb").boundingBox();
  check("no header: saved dock used", near(o, {x: 120, y: 64}, 0.5), JSON.stringify(o));
  await context.close();

  // old saved state (v1.0/1.1 collapsed, pinned 50 px from the right, custom size): docks; fields stay the panel's
  ({context, page, errors} = await open(browser, {data: variants.healthy, state: {collapsed: true, right: 50, y: 300, w: 400, h: 480, folds: {}, tab: "mem"}}));
  r = await rootBox(page);
  check("old saved state: collapsed circle docks", near(r, DOCK_SOLO, 1) && Math.abs(r.width - 32) <= 0.5, JSON.stringify(r));
  await page.locator(".hp-orb").click(); await settle(page);
  r = await rootBox(page);
  const stOld = await page.evaluate(() => window.__store.HealthPanel.state);
  check("old saved state: expands at right 50 / y 300 with the saved size", Math.abs(1600 - (r.x + r.width) - 50) <= 1 && Math.abs(r.y - 300) <= 1 && Math.abs(r.width - 400) <= 1 && Math.abs(r.height - 480) <= 1 && stOld.right === 50 && stOld.y === 300,
    JSON.stringify({r, stOld}));
  await context.close();

  // reduced motion
  ({context, page, errors} = await open(browser, {data: variants.healthy, state: {collapsed: true}, reducedMotion: "reduce"}));
  const rm = await page.evaluate(() => ({a: getComputedStyle(document.querySelector(".hp-orb")).animationName, t: getComputedStyle(document.querySelector(".hp-card")).transitionDuration}));
  await page.locator(".hp-orb").click();
  const ra = await page.evaluate(() => document.getAnimations().length);
  check("prefers-reduced-motion: no circle animation, no card fade, no grow", rm.a === "none" && /^0s/.test(rm.t) && ra === 0, JSON.stringify({rm, ra}));
  await context.close();

  // both plugins, both collapsed: UsagePanel rightmost, HealthPanel 8 px to its left, same size and glass
  ({context, page, errors} = await open(browser, {data: variants.cpu, withUsage: true, state: {collapsed: true}, usageState: {collapsed: true}}));
  await page.waitForSelector(".up-orb"); await page.waitForTimeout(1200); // HealthPanel starts first; its next dock poll sees .up-root
  const h = await page.locator(".hp-orb").boundingBox(), u = await page.locator(".up-orb").boundingBox();
  const inv = await page.evaluate(() => document.querySelector("[class*=inviteButton_]").getBoundingClientRect().x);
  const pair = await page.evaluate(() => [".hp-orb", ".up-orb"].map(s => { const cs = getComputedStyle(document.querySelector(s)); return [cs.width, cs.height, cs.borderTopWidth, cs.backgroundImage].join(" "); }));
  check("both docked: Usage right edge 8 px left of Invite, Health right edge 8 px left of Usage, same row, same look", Math.abs(u.x + 32 - (inv - 8)) <= 1 && Math.abs(h.x + 32 - (u.x - 8)) <= 1 &&
    Math.abs(h.y - u.y) <= 0.5 && pair[0] === pair[1] && errors.length === 0, JSON.stringify({h, u, inv, pair, errors}));
  await shot(page, "health-dock-pair", {selector: ".hp-root, .up-root", pad: 40});
  await context.close();
  ({context, page, errors} = await open(browser, {data: variants.cpu, withUsage: true, state: {collapsed: true}, usageState: {collapsed: true}, header: false}));
  await page.waitForSelector(".up-orb"); await page.waitForTimeout(1200);
  const h2 = await page.locator(".hp-orb").boundingBox(), u2 = await page.locator(".up-orb").boundingBox();
  check("both, no header, nothing saved: defaults Usage 296,41 and Health 256,41", near(u2, {x: 296, y: 41}, 0.5) && near(h2, {x: 256, y: 41}, 0.5), JSON.stringify({h2, u2}));
  await context.close();
}

async function dockTests(browser) {
  // 1. old state without mode -> floating with unchanged rect
  const oldState = {x: 150, y: 110, right: null, w: 370, h: 410, collapsed: false};
  let {context, page, errors} = await open(browser, {data: variants.healthy, state: oldState});
  const rect0 = await rootBox(page);
  check("dock: old state -> floating with unchanged rect", Math.abs(rect0.x - 150) <= 1 && Math.abs(rect0.y - 110) <= 1 && Math.abs(rect0.width - 370) <= 1 && Math.abs(rect0.height - 410) <= 1 && !(await page.locator("#dk-dock-col").count()), JSON.stringify(rect0));

  // 2. mode button -> root inside column, mode saved, #dk-dock-css present
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(80);
  const att = await page.evaluate(() => {
    const col = document.getElementById("dk-dock-col"), root = document.querySelector(".hp-root"), grip = document.querySelector(".hp-grip");
    const btn = document.querySelector('[data-act="mode"]');
    return {inCol: !!(col && col.contains(root)), css: !!document.getElementById("dk-dock-css"), mode: window.__store.HealthPanel.state.mode,
      cls: root.classList.contains("hp-attached"), pressed: btn.getAttribute("aria-pressed"), title: btn.title,
      gripHidden: getComputedStyle(grip).display === "none"};
  });
  check("dock: mode button attaches root inside column, saves mode, adds #dk-dock-css", att.inCol && att.css && att.mode === "attached" && att.cls && att.pressed === "true" && att.title === "Float" && att.gripHidden, JSON.stringify(att));
  const attachedBox = await rootBox(page);
  await page.locator(".hp-header").focus();
  await page.keyboard.press("ArrowLeft");
  const afterArrow = await rootBox(page);
  check("dock: header arrow keys no-op while attached", near(attachedBox, afterArrow, 0.5), JSON.stringify({attachedBox, afterArrow}));

  // 3. collapse -> circle, column and style gone; expand -> back
  await page.locator(".hp-toggle").click();
  await settle(page);
  const colGone = await page.evaluate(() => ({col: !!document.getElementById("dk-dock-col"), css: !!document.getElementById("dk-dock-css"), collapsed: document.querySelector(".hp-root").classList.contains("hp-collapsed")}));
  const orbBox = await rootBox(page);
  check("dock: collapse -> circle, column and style gone", !colGone.col && !colGone.css && colGone.collapsed && near(orbBox, DOCK_SOLO, 1), JSON.stringify({colGone, orbBox}));
  await page.locator(".hp-orb").click();
  await settle(page);
  const backIn = await page.evaluate(() => ({inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".hp-root"))), css: !!document.getElementById("dk-dock-css")}));
  check("dock: expand returns panel to column", backIn.inCol && backIn.css, JSON.stringify(backIn));

  // 4. float again -> previous x/y/w/h
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(80);
  const floatBack = await rootBox(page);
  const floatInfo = await page.evaluate(() => ({col: !!document.getElementById("dk-dock-col"), css: !!document.getElementById("dk-dock-css"), mode: window.__store.HealthPanel.state.mode}));
  check("dock: float again restores previous x/y/w/h and removes column", !floatInfo.col && !floatInfo.css && floatInfo.mode === "float" && Math.abs(floatBack.x - 150) <= 1 && Math.abs(floatBack.y - 110) <= 1 && Math.abs(floatBack.width - 370) <= 1 && Math.abs(floatBack.height - 410) <= 1, JSON.stringify({floatBack, floatInfo}));

  // 5. quick drop at right edge (< 300 ms) stays floating; hold >= 300 ms shows hint and attaches on drop
  const hbQ = await page.locator(".hp-header").boundingBox();
  await page.mouse.move(hbQ.x + 40, hbQ.y + 10); await page.mouse.down();
  await page.mouse.move(1590, 200, {steps: 4});
  const quickHint = await page.evaluate(() => { const h = document.querySelector(".dk-hint"); return !!(h && getComputedStyle(h).display !== "none"); });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const quickRes = await page.evaluate(() => ({mode: window.__store.HealthPanel.state.mode, inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".hp-root")))}));
  check("dock: quick drop at right edge (< 300 ms) shows no hint and stays floating", !quickHint && quickRes.mode === "float" && !quickRes.inCol, JSON.stringify({quickHint, quickRes}));

  const hb0 = await page.locator(".hp-header").boundingBox();
  await page.mouse.move(hb0.x + 40, hb0.y + 10); await page.mouse.down();
  await page.mouse.move(1590, 200, {steps: 4});
  await page.waitForTimeout(600);
  const hintOn = await page.evaluate(() => { const h = document.querySelector(".dk-hint"); return !!(h && getComputedStyle(h).display !== "none"); });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const dropAtt = await page.evaluate(() => {
    const h = document.querySelector(".dk-hint");
    return {inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".hp-root"))),
      hintVisible: !!(h && getComputedStyle(h).display !== "none"), mode: window.__store.HealthPanel.state.mode};
  });
  check("dock: holding floating panel at right edge >= 300 ms shows hint and attaches on drop", hintOn && dropAtt.inCol && !dropAtt.hintVisible && dropAtt.mode === "attached", JSON.stringify({hintOn, dropAtt}));

  // 6. handle drag -> width clamped and saved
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
  check("dock: handle drag clamps to [280, 640] and saves width", maxDrag.w === 640 && maxDrag.saved === 640 && minDrag.w === 280 && minDrag.saved === 280, JSON.stringify({maxDrag, minDrag}));

  // 7. header drag out -> floating
  const colRect = await page.locator("#dk-dock-col").boundingBox();
  const ahb = await page.locator(".hp-header").boundingBox();
  await page.mouse.move(ahb.x + 40, ahb.y + 10); await page.mouse.down();
  await page.mouse.move(colRect.x - 10, ahb.y + 10, {steps: 4});
  const stillAttached = await page.evaluate(() => window.plugin.state.mode === "attached");
  await page.mouse.move(colRect.x - 120, ahb.y + 80, {steps: 6});
  await page.mouse.up();
  await page.waitForTimeout(80);
  const draggedOut = await page.evaluate(() => ({mode: window.__store.HealthPanel.state.mode, col: !!document.getElementById("dk-dock-col"), inBody: document.querySelector(".hp-root").parentNode === document.body}));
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
    return {same: colBefore === colAfter, removed, hasPh, inCol: !!(colAfter && colAfter.contains(document.querySelector(".hp-root")))};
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
    const ok = reg.v === 5 && destroyed && reg.has("dummy") && reg.has("health") &&
      !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(dummy));
    reg.detach("dummy"); dummy.remove();
    return {ok, v: reg.v, destroyed};
  });
  check("dock: fake v0 window.__dcDock upgraded with entries kept", upgraded.ok, JSON.stringify(upgraded));
  check("dock: no page errors", errors.length === 0, errors.join("; "));
  await context.close();
}

async function demo(browser) {
  const dir = path.join(SHOTS, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  const viewport = {width: 1280, height: 800};
  fs.mkdirSync(dir, {recursive: true});
  const {context, page} = await open(browser, {data: variants.healthy, video: true, viewport, state: {right: 120, y: 60}});
  const cdp = await context.newCDPSession(page);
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
  const moveTo = async (loc, dx = 0, dy = 0) => { const b = await loc.boundingBox(); await page.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy, {steps: 10}); };
  const click = async loc => { await moveTo(loc); await page.mouse.down(); await page.mouse.up(); };
  const swap = d => setFile(page, JSON.stringify(d));
  await page.mouse.move(640, 400);
  await cap("Healthy: every metric inside its normal range"); await pause(2200);
  await cap("Click a row for details"); await click(page.locator(".hp-mrow-cpu")); await pause(1700);
  await click(page.locator(".hp-mrow-cpu")); await pause(300);
  await cap("CPU pegged: the alert names the app responsible"); await swap(variants.cpu); await pause(2600);
  await cap("Memory pressure critical: who holds the memory"); await swap(variants.memory);
  await click(page.locator(".hp-seg-btn", {hasText: "Memory"})); await pause(2600);
  await cap("Collapsed: the key numbers, plus the cause");
  await click(page.locator(".hp-toggle")); await pause(2400);
  await cap("Drag anywhere; it stays inside the window");
  const hb = await page.locator(".hp-header").boundingBox();
  await page.mouse.move(hb.x + 30, hb.y + 12, {steps: 8}); await page.mouse.down();
  await page.mouse.move(380, 300, {steps: 18}); await page.mouse.move(-200, 1200, {steps: 18}); await page.mouse.up(); await pause(1000);
  await click(page.locator(".hp-toggle")); await pause(600);
  await cap("Resize from the corner");
  const g = await page.locator(".hp-grip").boundingBox();
  await page.mouse.move(g.x + 7, g.y + 7, {steps: 10}); await page.mouse.down();
  await page.mouse.move(g.x + 110, g.y - 120, {steps: 18}); await page.mouse.up(); await pause(1200);
  await cap("Battery low and discharging"); await swap(variants.battery); await pause(2200);
  await cap("Old data is flagged as stale"); await swap(variants.stale); await pause(2200);
  await cap(""); await pause(400);
  await cdp.send("Page.stopScreencast");
  await context.close();
}

const frames = [];
function encodeVideo() {
  const dir = path.join(SHOTS, "video-tmp");
  const out = path.join(SHOTS, "health-demo.mp4");
  if (frames.length < 2) { results.push(["FAIL", "video: no screencast frames", String(frames.length)]); return; }
  // Concat list with each frame's real on-screen duration (the screencast only sends a frame when something changed).
  const lines = [];
  frames.forEach((f, i) => { lines.push("file '" + f.file + "'"); lines.push("duration " + Math.max(0.01, ((frames[i + 1] || {ts: f.ts + 0.4}).ts - f.ts)).toFixed(3)); });
  lines.push("file '" + frames[frames.length - 1].file + "'");
  fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
  const total = frames[frames.length - 1].ts - frames[0].ts + 0.4;
  require("child_process").execFileSync(process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out], {cwd: dir, stdio: "inherit"});
  fs.rmSync(dir, {recursive: true, force: true});
  const size = fs.statSync(out).size;
  results.push([total < 30 ? "PASS" : "FAIL", "video saved (" + total.toFixed(1) + " s, " + frames.length + " frames, " + Math.round(size / 1024) + " KB)", out]);
}

main().catch(e => { console.error(e); process.exitCode = 1; });
