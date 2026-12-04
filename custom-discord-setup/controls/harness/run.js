// Headless checks for ControlsPanel (plain browser, fake BetterDiscord and fake Discord voice engine).
// Usage: PW=<playwright-core> CHROME=<headless shell> SHOT_DIR=<dir> SHOT_PREFIX=<p> node controls/harness/run.js [--video | --video-sound]
// --video records a short demo of the Look section (every control moved, then Reset look); --video-sound one of the
// three docked circles, expanding Controls, mute, slider. Playwright recordVideo when its own ffmpeg build is installed,
// otherwise DevTools screencast frames encoded by the system ffmpeg (as health/harness/run.js does).
// Covers what harness/mute-check.js used to check for UsagePanel (all three audio layers), the hand-over from
// UsagePanel 1.8 (mute), Frosted Glass Look controls + generic fallback, the Themes switches, the shared dock row
// with UsagePanel and HealthPanel, and the title-bar row (sidebar hidden).
const path = require("path"), fs = require("fs");
const {execFileSync} = require("child_process");
const {chromium} = require(process.env.PW || "playwright-core");
const CONTROLS = path.resolve(__dirname, "..");
const DEV = path.resolve(CONTROLS, "..");
const SHOTS = process.env.SHOT_DIR || path.join(CONTROLS, "shots");
const PREFIX = process.env.SHOT_PREFIX || "";
const PAGE = "file://" + path.join(__dirname, "harness.html");
// CHECK_OLD=1 runs against the committed plugin files (to see which regression checks the fixes answer)
let GIT_PREFIX = "";
try { GIT_PREFIX = execFileSync("git", ["-C", DEV, "rev-parse", "--show-prefix"], {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim(); } catch (error) { /* not a git repo */ }
const read = p => process.env.CHECK_OLD && /plugin\.js$/.test(p) ? execFileSync("git", ["-C", DEV, "show", "HEAD:" + GIT_PREFIX + p], {encoding: "utf8"}) : fs.readFileSync(path.join(DEV, p), "utf8");
// Minimal faithful stand-in for UsagePanel 1.8.1's audioHooks contract (override with UP_OLD_FILE if needed).
const UP_OLD_STUB = `
module.exports = class UsagePanel {
  constructor() {
    this.state = Object.assign({muted: false, savedVolume: 100}, BdApi.Data.load("UsagePanel", "state") || {});
    this.audioHooks = null;
  }
  start() {
    if (!this.state.muted) return;
    const h = this.audioHooks = {
      play: HTMLMediaElement.prototype.play,
      connect: AudioNode.prototype.connect,
      disconnect: AudioNode.prototype.disconnect,
      gains: new Set(),
      byCtx: new WeakMap(),
      els: new Set(),
    };
    const self = this;
    HTMLMediaElement.prototype.play = function () {
      if (self.audioHooks === h) { this.muted = true; h.els.add(this); }
      return h.play.apply(this, arguments);
    };
    AudioNode.prototype.connect = function (dest) {
      if (self.audioHooks === h && dest && this.context && dest === this.context.destination) {
        let g = h.byCtx.get(this.context);
        if (!g) { g = this.context.createGain(); g.gain.value = 0; h.connect.call(g, dest); h.byCtx.set(this.context, g); h.gains.add(g); }
        h.connect.call(this, g);
        return g;
      }
      return h.connect.apply(this, arguments);
    };
    for (const el of document.querySelectorAll("audio, video")) { el.muted = true; h.els.add(el); }
    try { BdApi.Webpack.getByKeys("setOutputVolume").setOutputVolume(0); } catch (e) {}
  }
  stop() {
    const h = this.audioHooks;
    if (!h) return;
    this.audioHooks = null;
    HTMLMediaElement.prototype.play = h.play;
    AudioNode.prototype.connect = h.connect;
    AudioNode.prototype.disconnect = h.disconnect;
    for (const g of h.gains) g.gain.value = 1;
    for (const el of h.els) el.muted = false;
    try { BdApi.Webpack.getByKeys("setOutputVolume").setOutputVolume(this.state.savedVolume || 100); } catch (e) {}
  }
};
`;
const upOldSrc = process.env.UP_OLD_FILE ? fs.readFileSync(process.env.UP_OLD_FILE, "utf8") : UP_OLD_STUB;
const SRC = {
  cp: read("controls/ControlsPanel.plugin.js"),
  up: read("UsagePanel.plugin.js"),
  hp: read("health/HealthPanel.plugin.js"),
  // UsagePanel 1.8.1, the last version that owned the mute button (the one ControlsPanel takes over from)
  upOld: upOldSrc,
};
const noImports = css => css.replace(/^@import .*$/mg, "");
const FG_THEME_FILE = read("theme/FrostedGlass.theme.css");
const FG_VERSION = (FG_THEME_FILE.match(/@version\s+([^\s]+)/) || [])[1] || "3.0.7";
const STUB_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const usageSample = read("usage.sample.json");
const NOW = Date.parse(JSON.parse(usageSample).generated_at) + 7 * 60000;
const health = JSON.parse(read("health/harness/data/healthy.json"));
health.generated_at = new Date(NOW - 4000).toISOString();
const FILES = {"/BD/usage-panel/usage.json": usageSample, "/BD/usage-panel/health.json": JSON.stringify(health)};
const C = {collapsed: true};

const results = [];
const check = (name, ok, extra) => { results.push([ok ? "PASS" : "FAIL", name, ok ? "" : String(extra === undefined ? "" : extra).slice(0, 500)]); };

async function open(browser, opts = {}) {
  const viewport = opts.viewport || {width: 1600, height: 900};
  const context = await browser.newContext({viewport, deviceScaleFactor: opts.scale || 1, locale: "en-US", timezoneId: "UTC",
    reducedMotion: opts.reducedMotion || "no-preference", recordVideo: opts.recordVideo ? {dir: opts.recordVideo, size: viewport} : undefined});
  await context.route(/^https?:\/\//, r => r.fulfill({status: 200, contentType: "image/gif", body: STUB_GIF}));
  await context.addInitScript(dc => { window.__DC = dc; }, {files: FILES, now: NOW, stores: opts.stores || {}, vol: opts.vol === undefined ? 80 : opts.vol,
    srcs: SRC, boot: opts.boot || [["ControlsPanel", "cp"]], header: opts.header !== false, invite: opts.invite !== false, cursor: !!opts.video,
    themes: opts.themes});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(PAGE);
  await page.waitForTimeout(opts.wait === undefined ? 250 : opts.wait);
  return {context, page, errors};
}

async function shot(page, name, selectors = [".dc-root"], pad = 14) {
  await page.waitForTimeout(250);
  const boxes = [];
  for (const s of selectors.concat(".dc-card")) {
    const ok = await page.evaluate(s => { const n = document.querySelector(s); return !!n && getComputedStyle(n).visibility === "visible"; }, s);
    if (ok) boxes.push(await page.locator(s).first().boundingBox());
  }
  const vp = page.viewportSize();
  const x = Math.max(0, Math.min(...boxes.map(b => b.x)) - pad), y = Math.max(0, Math.min(...boxes.map(b => b.y)) - pad);
  const x1 = Math.min(vp.width, Math.max(...boxes.map(b => b.x + b.width)) + pad), y1 = Math.min(vp.height, Math.max(...boxes.map(b => b.y + b.height)) + pad);
  await page.screenshot({path: path.join(SHOTS, PREFIX + name + ".png"), clip: {x, y, width: x1 - x, height: y1 - y}});
}

const near = (a, b, tol = 1) => Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol;
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const settle = page => page.waitForTimeout(250);
const cp = "window.__addons.ControlsPanel.instance";
const st = page => page.evaluate(() => JSON.parse(JSON.stringify(window.__addons.ControlsPanel.instance.state)));
const saved = page => page.evaluate(() => window.__store.ControlsPanel && window.__store.ControlsPanel.state);
const vol = page => page.evaluate(() => window.__vol);
const calls = page => page.evaluate(() => window.__volCalls.slice());
const collapsed = page => page.evaluate(() => document.querySelector(".dc-root").classList.contains("dc-collapsed"));
const orbInfo = page => page.evaluate(() => {
  const o = document.querySelector(".dc-orb"), cs = getComputedStyle(o), svg = o.querySelector("svg");
  return {muted: o.getAttribute("data-muted"), icon: svg ? svg.getAttribute("class").replace(/.*dc-icon-/, "") : null, ring: cs.borderTopColor, color: cs.color, label: o.getAttribute("aria-label")};
});
async function cardText(page) {
  const o = await page.locator(".dc-orb").boundingBox();
  await page.mouse.move(o.x + o.width / 2, o.y + o.height / 2);
  await page.waitForTimeout(200);
  const t = await page.locator(".dc-card").innerText();
  return t;
}
// Audio probes in the page: an existing <video>, a Web Audio graph connected to the destination, a fresh new Audio().
const AUDIO_SETUP = () => {
  window.__probe = () => {
    const ctx = new AudioContext(); const osc = ctx.createOscillator(); const an = ctx.createAnalyser();
    osc.connect(an); const ret = an.connect(ctx.destination);
    return {gain: ret && ret.gain ? ret.gain.value : "no-gain-node", node: ret};
  };
  window.__vid = document.createElement("video"); document.body.appendChild(window.__vid);
  window.__early = window.__probe();
};
const AUDIO_STATE = () => {
  const a = new Audio(); a.volume = 1; a.play().catch(() => {});
  const fresh = window.__probe();
  const natives = [HTMLMediaElement.prototype.play, AudioNode.prototype.connect, AudioNode.prototype.disconnect].map(f => /native code/.test(String(f)));
  return {vol: window.__vol, newMuted: a.muted, newVolume: Math.round(a.volume * 100) / 100, vidMuted: window.__vid.muted, vidVolume: Math.round(window.__vid.volume * 100) / 100,
    freshGain: fresh.gain, earlyGain: window.__early.node && window.__early.node.gain ? Math.round(window.__early.node.gain.value * 100) / 100 : window.__early.gain, natives};
};

async function main() {
  const video = process.argv.includes("--video") ? "look" : process.argv.includes("--video-sound") ? "sound" : process.argv.includes("--video-themes") ? "themes" : process.argv.includes("--video-per-theme") ? "per-theme" : null;
  fs.mkdirSync(SHOTS, {recursive: true});
  staticChecks();
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  try {
    if (video === "sound") await demo(browser);
    else if (video === "look") await demoLook(browser);
    else if (video === "themes") await demoThemes(browser);
    else if (video === "per-theme") await demoPerThemeLook(browser);
    else { await basics(browser); await audio(browser); await handover(browser); await docking(browser); await fixes(browser); await themesTests(browser); await themeLookTests(browser); await dockTests(browser); }
  } finally { await browser.close(); }
  for (const r of results) console.log(r.filter(Boolean).join("  "));
  const fails = results.filter(r => r[0] === "FAIL").length;
  console.log(results.length + " checks, " + (fails ? fails + " FAILED" : "all passed"));
  process.exitCode = fails ? 1 : 0;
}

function staticChecks() {
  const code = SRC.cp.replace(/const CSS = `[\s\S]*?`;/, "");
  const css = (SRC.cp.match(/const CSS = `([\s\S]*?)`;/) || [])[1] || "";
  check("metadata header", /@name ControlsPanel\b/.test(SRC.cp) && /@version 1\.5\.1\b/.test(SRC.cp));
  check("source: no innerHTML / outerHTML / insertAdjacentHTML / document.write", !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
  check("source: no network APIs, no require()", !/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|https?:\/\/(?!www\.w3\.org)/.test(code) && !/\brequire\(/.test(code));
  const bd = [...new Set([...code.matchAll(/BdApi\.([A-Za-z]+\.[A-Za-z]+)/g)].map(m => m[1]))].sort();
  check("source: only the BdApi calls it needs", bd.every(c => ["DOM.addStyle", "DOM.removeStyle", "Data.load", "Data.save", "Webpack.getStore", "Webpack.getByKeys", "Plugins.get", "UI.showToast"].includes(c)) && /BdApi\.Themes\b/.test(code), bd.join(","));
  check("css: no backdrop-filter, no infinite animation", !/backdrop-filter/.test(css) && !/infinite/.test(css));
  check("css: its own title-bar rule: a 24 px circle, only the round button scaled (the hover card keeps its size)", /html\[data-cv-nosidebar\] \.dc-root\.dc-collapsed \{ transform: none !important; width: 24px; height: 24px;/.test(css) && /html\[data-cv-nosidebar\] \.dc-root\.dc-collapsed \.dc-orb \{ transform: scale\(0\.75\);/.test(css));
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const bad = [];
  let i = 0, inKeyframes = false, buf = "";
  while (i < clean.length) {
    const ch = clean[i++];
    if (ch === "{") {
      const sel = buf.trim(); buf = "";
      if (sel.startsWith("@keyframes")) { inKeyframes = true; continue; }
      if (sel.startsWith("@media")) continue;
      if (!inKeyframes) for (const s of sel.split(",")) if (!/^(html\[data-cv-nosidebar\] )?\.dc-root/.test(s.trim())) bad.push(s.trim());
      let d = 1; while (d && i < clean.length) { const c = clean[i++]; if (c === "{") d++; else if (c === "}") d--; }
    } else if (ch === "}") { inKeyframes = false; buf = ""; }
    else buf += ch;
  }
  check("css: every selector scoped under .dc-root", bad.length === 0, bad.join(" | "));
  check("UsagePanel: no audio code left (1.10+)", !/installAudioHooks|setOutputVolume|MediaEngineStore|HTMLMediaElement|AudioNode|data-act", "mute"|up-orb-mute/.test(SRC.up) && /@version 1\.(1[0-9])\.\d+\b/.test(SRC.up)); // 1.10 or later (no audio code since 1.9)
  check("UsagePanel: no palette code left (swatches, PALETTES, data-cv-palette writes)", !/applyPalette|PALETTES|up-swatch|dataset\.cvPalette|setAttribute\("data-cv-palette"|removeAttribute\("data-cv-palette"/.test(SRC.up));
  const fgClean = FG_THEME_FILE.replace(/\/\*[\s\S]*?\*\//g, "");
  const fgHashed = fgClean.split("\n").filter(l => /(^|[\s,>+~(])\.[a-zA-Z]+_[A-Za-z0-9-]{4,}\b/.test(l));
  check("FrostedGlass theme: self-contained (no @import), no hashed Discord classes, no animations",
    /@name Frosted Glass\b/.test(FG_THEME_FILE) && /@version 3\.\d+\.\d+\b/.test(FG_THEME_FILE) &&
    !/@import\b/.test(fgClean) && fgHashed.length === 0 && !/@keyframes|animation\s*:/.test(fgClean), fgHashed.join(" | ").slice(0, 300));
}

// First start, the docked circle, the hover card, quick mute, expand / collapse, drag, resize, keyboard.
async function basics(browser) {
  let {context, page, errors} = await open(browser);
  let o = await page.locator(".dc-orb").boundingBox();
  check("first start: collapsed, a 32 px circle in the rightmost header slot (alone)", await collapsed(page) && near(o, {x: 296, y: 42}) && Math.abs(o.width - 32) <= 0.5, JSON.stringify(o));
  const s0 = await saved(page);
  check("first start: state saved at once, unmuted, volume taken from Discord (80)", s0 && s0.muted === false && s0.volume === 80, JSON.stringify(s0));
  let oi = await orbInfo(page);
  check("sound on: speaker-with-waves icon, accent ring, label gives the volume and the quick mute", oi.muted === "false" && oi.icon === "sound" && !oi.ring.includes("242, 86, 92") &&
    /^Controls: Discord audio on, volume 80 %\. Right-click or press M to mute\. Expand panel$/.test(oi.label), JSON.stringify(oi));
  check("docked at rest: card hidden, card ignores the pointer", await page.evaluate(() => { const c = getComputedStyle(document.querySelector(".dc-card")); return c.visibility === "hidden" && c.pointerEvents === "none"; }));
  let t = await cardText(page);
  let c = await page.locator(".dc-card").boundingBox();
  check("hover card: Controls · Sound on · Volume 80 % · right-click hint, below the circle", /Controls/.test(t) && /Sound on/.test(t) && /Volume 80 %/.test(t) && /right-click to mute/.test(t) && c.y >= o.y + o.height + 4, t.replace(/\n/g, " | "));
  await shot(page, "controls-dock-on", [".dc-root", "#fake-header"]);
  await page.locator(".dc-orb").click({button: "right"});
  await settle(page);
  oi = await orbInfo(page);
  t = await cardText(page);
  check("right-click mutes without expanding: Discord volume 0, saved", await collapsed(page) && (await vol(page)) === 0 && (await saved(page)).muted === true && (await saved(page)).volume === 80);
  check("muted circle: crossed-out speaker, red ring and red icon, label says muted", oi.muted === "true" && oi.icon === "muted" && oi.ring.includes("242, 86, 92") && /255, 123, 114/.test(oi.color) &&
    /Discord audio is muted; unmuting restores 80 %\. Right-click or press M to unmute/.test(oi.label), JSON.stringify(oi));
  check("muted card: Muted · Unmute restores 80 %", /Muted/.test(t) && /Unmute restores 80 %/.test(t) && /right-click to unmute/.test(t), t.replace(/\n/g, " | "));
  await shot(page, "controls-dock-muted", [".dc-root", "#fake-header"]);
  await page.locator(".dc-orb").click({button: "right"});
  check("right-click again unmutes: volume back to 80", (await vol(page)) === 80 && (await orbInfo(page)).icon === "sound");
  await page.locator(".dc-orb").focus();
  await page.keyboard.press("m");
  const km = await vol(page);
  await page.keyboard.press("m");
  check("M on the focused circle toggles mute", km === 0 && (await vol(page)) === 80 && await collapsed(page));
  check("plugin set Discord's volume only for those toggles", JSON.stringify(await calls(page)) === "[0,80,0,80]", JSON.stringify(await calls(page)));
  await page.mouse.move(800, 600);
  await page.locator(".dc-orb").click(); await settle(page);
  let p = await page.locator(".dc-root").boundingBox();
  check("click expands at the panel's default spot (right 708, y 80)", !(await collapsed(page)) && Math.abs(1600 - (p.x + p.width) - 708) <= 1 && Math.abs(p.y - 80) <= 1, JSON.stringify(p));
  const panel = await page.evaluate(() => ({pressed: document.querySelector(".dc-mute").getAttribute("aria-pressed"), slider: document.querySelector(".dc-volume .dc-slider").value,
    max: document.querySelector(".dc-volume .dc-slider").max, pct: document.querySelector(".dc-pct").textContent, text: document.querySelector(".dc-root").innerText}));
  check("panel: Sound section with a mute toggle and a 0-100 slider at 80 %", panel.pressed === "false" && panel.slider === "80" && panel.max === "100" && panel.pct === "80 %" && /SOUND/i.test(panel.text), JSON.stringify(panel));
  await shot(page, "controls-panel-on");
  const hb = await page.locator(".dc-header").boundingBox();
  await page.mouse.move(hb.x + 30, hb.y + 10); await page.mouse.down();
  await page.mouse.move(300, 200, {steps: 8}); await page.mouse.up();
  p = await page.locator(".dc-root").boundingBox();
  let s = await st(page);
  check("drag the header: panel follows the pointer, left-anchored, saved", Math.abs(p.x - 270) <= 2 && Math.abs(p.y - 190) <= 2 && s.x === Math.round(p.x) && s.right === null && (await saved(page)).x === s.x, JSON.stringify({p, s}));
  await page.locator(".dc-toggle").click(); await settle(page);
  o = await page.locator(".dc-orb").boundingBox();
  check("collapse returns to the dock", await collapsed(page) && near(o, {x: 296, y: 42}), JSON.stringify(o));
  await page.locator(".dc-orb").click(); await settle(page);
  const p2 = await page.locator(".dc-root").boundingBox();
  check("expand again opens where it was dragged", near(p2, p), JSON.stringify({p, p2}));
  const g = await page.locator(".dc-grip").boundingBox();
  await page.mouse.move(g.x + 7, g.y + 7); await page.mouse.down(); await page.mouse.move(g.x + 90, g.y + 60, {steps: 6}); await page.mouse.up();
  const big = await page.locator(".dc-root").boundingBox();
  await page.locator(".dc-grip").dblclick();
  const reset = await page.locator(".dc-root").boundingBox();
  check("grip resizes; double-click resets to 260 px", big.width > p2.width + 60 && big.height > p2.height + 40 && Math.abs(reset.width - 260) <= 1, JSON.stringify({p2, big, reset}));
  await page.locator(".dc-header").focus();
  await page.keyboard.press("Escape");
  check("Escape collapses and focuses the circle", await collapsed(page) && await page.evaluate(() => document.activeElement === document.querySelector(".dc-orb")));
  await page.keyboard.press("Enter");
  check("Enter on the circle expands (focus to the chevron)", !(await collapsed(page)) && await page.evaluate(() => document.activeElement.classList.contains("dc-toggle")));
  await page.waitForTimeout(600);
  await page.locator(".dc-header .dc-title").dblclick(); await settle(page);
  check("header double-click collapses", await collapsed(page));
  await page.locator(".dc-orb").dblclick(); await settle(page);
  check("double-click on the circle leaves it expanded", !(await collapsed(page)));
  check("no page errors (basics)", errors.length === 0, errors.join("; "));
  await context.close();

  // reduced motion; no idle animation
  ({context, page, errors} = await open(browser, {reducedMotion: "reduce"}));
  const rm = await page.evaluate(() => ({a: getComputedStyle(document.querySelector(".dc-orb")).animationName, t: getComputedStyle(document.querySelector(".dc-card")).transitionDuration}));
  await page.locator(".dc-orb").click();
  const ra = await page.evaluate(() => document.getAnimations().filter(a => a.effect && a.effect.target && a.effect.target.closest && a.effect.target.closest(".dc-root")).length); // the panel's own (the theme's background drifts on its own)
  check("prefers-reduced-motion: no circle animation, no card fade, no grow", rm.a === "none" && /^0s/.test(rm.t) && ra === 0, JSON.stringify({rm, ra}));
  await context.close();
  ({context, page, errors} = await open(browser));
  check("circle: no endless or idle animation", await page.evaluate(() => new Promise(res => setTimeout(() => res(document.getAnimations().filter(a => a.effect && a.effect.target && a.effect.target.closest && a.effect.target.closest(".dc-root")).length === 0), 300))));
  await page.evaluate(() => window.setSidebarWidth(520)); await page.waitForTimeout(150);
  o = await page.locator(".dc-orb").boundingBox();
  check("follows a sidebar resize", near(o, {x: 520 - 6 - 32 - 8 - 32, y: 42}), JSON.stringify(o));
  await page.evaluate(() => { window.setSidebarWidth(null); window.fakeHeader(false); }); await page.waitForTimeout(1200);
  o = await page.locator(".dc-orb").boundingBox();
  check("header gone (DMs): stays at the last dock seen (x 442 from the wide sidebar)", near(o, {x: 442, y: 42}), JSON.stringify(o));
  check("no page errors (tracking)", errors.length === 0, errors.join("; "));
  await context.close();
}

// Mute and volume across all three layers (what harness/mute-check.js checked for UsagePanel 1.8).
async function audio(browser) {
  let {context, page, errors} = await open(browser, {stores: {ControlsPanel: {collapsed: false}}});
  await page.evaluate(AUDIO_SETUP);
  await page.locator(".dc-mute").click();
  let r = await page.evaluate(AUDIO_STATE);
  check("mute: Discord volume 0", r.vol === 0, r.vol);
  check("mute: new Audio() muted on play, existing video muted", r.newMuted && r.vidMuted, JSON.stringify(r));
  check("mute: Web Audio gain 0 (new and existing graphs)", r.freshGain === 0 && r.earlyGain === 0, JSON.stringify(r));
  check("mute: button pressed, chip says Muted", await page.evaluate(() => document.querySelector(".dc-mute").getAttribute("aria-pressed") === "true" && /Muted/.test(document.querySelector(".dc-chip").textContent)));
  await shot(page, "controls-panel-muted");
  await page.locator(".dc-volume .dc-slider").fill("40");
  let s = await st(page);
  check("slider while muted: sets the restore level only (Discord stays at 0)", (await vol(page)) === 0 && s.volume === 40 && s.muted &&
    await page.evaluate(() => document.querySelector(".dc-pct").textContent === "40 %"), JSON.stringify(s));
  await page.locator(".dc-mute").click();
  r = await page.evaluate(AUDIO_STATE);
  check("unmute: Discord volume restored to the slider's 40", r.vol === 40, r.vol);
  check("unmute: media elements unmuted and played at 40 % of their own volume", !r.newMuted && !r.vidMuted && r.newVolume === 0.4 && r.vidVolume === 0.4, JSON.stringify(r));
  check("unmute: Web Audio gain 0.4", Math.abs(r.freshGain - 0.4) < 0.001 && r.earlyGain === 0.4, JSON.stringify(r));
  await page.locator(".dc-volume .dc-slider").focus();
  await page.keyboard.press("ArrowRight");
  check("slider keyboard: ArrowRight -> 41 %, Discord 41", (await vol(page)) === 41 && (await st(page)).volume === 41);
  const sb = await page.locator(".dc-volume .dc-slider").boundingBox();
  await page.mouse.move(sb.x + sb.width * 0.4, sb.y + sb.height / 2); await page.mouse.down();
  await page.mouse.move(sb.x + sb.width + 30, sb.y + sb.height / 2, {steps: 8}); await page.mouse.up();
  r = await page.evaluate(AUDIO_STATE);
  check("slider dragged to the end: 100 % = Discord's normal 100; elements back to their own volume, gain 1", r.vol === 100 && r.newVolume === 1 && r.vidVolume === 1 && r.freshGain === 1 && r.earlyGain === 1, JSON.stringify(r));
  check("slider value saved (once the drag ends)", await page.waitForTimeout(1200).then(() => saved(page)).then(v => v.volume === 100));
  await page.evaluate(() => window.externalVolume(150));
  await page.waitForTimeout(50);
  s = await st(page);
  const ui = await page.evaluate(() => ({pct: document.querySelector(".dc-pct").textContent, slider: document.querySelector(".dc-volume .dc-slider").value, title: document.querySelector(".dc-volume .dc-slider").title}));
  check("Discord's own slider set to 150 (boost): followed; slider shows 100 %, boost noted", s.volume === 150 && ui.pct === "100 %" && ui.slider === "100" && /boost \(150\)/.test(ui.title), JSON.stringify({s, ui}));
  await page.locator(".dc-mute").click(); await page.locator(".dc-mute").click();
  check("mute + unmute keeps the boost (150)", (await vol(page)) === 150);
  await page.locator(".dc-mute").click();
  await page.evaluate(() => window.externalVolume(70));
  await page.waitForTimeout(50);
  s = await st(page);
  check("Discord's own slider moved while muted: back to 0, new restore level 70", (await vol(page)) === 0 && s.volume === 70 && s.muted, JSON.stringify(s));
  r = await page.evaluate(() => { window.stopPlugin("ControlsPanel"); return {vol: window.__vol, left: document.querySelectorAll(".dc-root, #bd-style-ControlsPanel").length}; });
  check("switched off while muted: panel and style removed; audio untouched during the 1.5 s hand-over window", r.vol === 0 && r.left === 0, JSON.stringify(r));
  await page.waitForTimeout(1700);
  r = await page.evaluate(AUDIO_STATE);
  check("switched off: after the window Discord's volume is back (70), elements unmuted, gains 1, browser functions native", r.vol === 70 && !r.newMuted && !r.vidMuted && r.freshGain === "no-gain-node" && r.earlyGain === 1 && r.natives.every(Boolean), JSON.stringify(r));
  check("no page errors (audio)", errors.length === 0, errors.join("; "));
  await context.close();
}

// Taking over from UsagePanel 1.8.x: the live sequence (old UsagePanel muted and running, ControlsPanel enabled,
// then UsagePanel hot-reloaded to 1.9) and the saved-data path. No step may set Discord's volume above 0.
async function handover(browser) {
  const OLD = {collapsed: true, muted: true, savedVolume: 100, palette: "forest", dock: {x: 296, y: 41}};
  let {context, page, errors} = await open(browser, {stores: {UsagePanel: OLD}, vol: 0, boot: [["UsagePanel", "upOld"]]});
  await page.evaluate(AUDIO_SETUP);
  let r = await page.evaluate(() => { const before = window.__probe().gain; window.startPlugin("ControlsPanel", "cp");
    return {before, oldHooks: window.__addons.UsagePanel.instance.audioHooks, st: window.__addons.ControlsPanel.instance.state}; });
  check("old UsagePanel 1.8.1 running muted: its fresh Web Audio gain was 0 (setup)", r.before === 0, JSON.stringify(r.before));
  check("ControlsPanel first start: takes the mute (muted, volume 100) and UsagePanel's hooks", r.st.muted === true && r.st.volume === 100 && r.oldHooks === null, JSON.stringify(r));
  check("taken over: saved at once", await saved(page).then(v => v && v.muted === true && v.volume === 100));
  await page.waitForTimeout(300);
  check("taken over: circle shows muted", (await orbInfo(page)).icon === "muted");
  r = await page.evaluate(() => { window.reloadPlugin("UsagePanel", "up"); return {version: window.__addons.UsagePanel.instance.constructor === undefined, vol: window.__vol}; });
  await page.waitForTimeout(100);
  r = await page.evaluate(AUDIO_STATE);
  check("UsagePanel hot-reloaded 1.8.1 -> 1.9: Discord stays at 0, nothing unmuted", r.vol === 0 && r.newMuted && r.vidMuted && r.freshGain === 0 && r.earlyGain === 0 && !r.natives.some(Boolean), JSON.stringify(r));
  await page.waitForTimeout(1800);
  r = await page.evaluate(AUDIO_STATE);
  check("... and still after 1.8 s (no delayed restore)", r.vol === 0 && r.newMuted && r.freshGain === 0, JSON.stringify(r));
  await page.evaluate(() => window.reloadPlugin("ControlsPanel", "cp"));
  r = await page.evaluate(AUDIO_STATE);
  await page.waitForTimeout(1800);
  const r2 = await page.evaluate(AUDIO_STATE);
  check("ControlsPanel hot-reloaded (stop, start): stays muted throughout, hooks stay on", r.vol === 0 && r.newMuted && r.vidMuted && r.freshGain === 0 && r2.vol === 0 && r2.newMuted && r2.earlyGain === 0 && !r2.natives.some(Boolean), JSON.stringify({r, r2}));
  const all = await calls(page);
  check("whole sequence: no plugin ever set Discord's volume above 0", all.every(v => v === 0), JSON.stringify(all));
  const end = await page.evaluate(() => ({cp: window.__store.ControlsPanel.state, up: window.__store.UsagePanel.state}));
  check("end state: ControlsPanel muted with volume 100; UsagePanel's palette kept", end.cp.muted === true && end.cp.volume === 100 && end.up.palette === "forest", JSON.stringify(end));
  await page.locator(".dc-orb").click({button: "right"});
  check("unmute afterwards restores the pre-mute 100", (await vol(page)) === 100);
  check("no page errors (handover)", errors.length === 0, errors.join("; "));
  await context.close();

  // Wrong order safety net: old UsagePanel restores the volume on its own (hooks not taken over) while ControlsPanel is muted
  ({context, page, errors} = await open(browser, {stores: {ControlsPanel: {collapsed: true, muted: true, volume: 90}}, vol: 0}));
  await page.evaluate(() => window.externalVolume(100));
  await page.waitForTimeout(50);
  check("something else sets the volume while muted: put back to 0 at once, restore level follows (100)", (await vol(page)) === 0 && (await st(page)).volume === 100);
  await context.close();

  // UsagePanel not running any more: its saved state is read on the first start only
  ({context, page, errors} = await open(browser, {stores: {UsagePanel: {muted: true, savedVolume: 120}}, vol: 0, boot: [["UsagePanel", "up"], ["ControlsPanel", "cp"]]}));
  let s = await st(page);
  check("first start, saved UsagePanel mute only: muted, volume 120, Discord left at 0", s.muted && s.volume === 120 && (await vol(page)) === 0 && (await calls(page)).length === 0, JSON.stringify(s));
  await page.locator(".dc-orb").click({button: "right"});
  check("... unmute restores 120", (await vol(page)) === 120);
  await context.close();
  ({context, page, errors} = await open(browser, {stores: {UsagePanel: {muted: true, savedVolume: 120}, ControlsPanel: {collapsed: true, muted: false, volume: 80}}, vol: 80, boot: [["UsagePanel", "up"], ["ControlsPanel", "cp"]]}));
  s = await st(page);
  check("later starts ignore UsagePanel's old keys (own state wins)", !s.muted && s.volume === 80 && (await vol(page)) === 80 && (await calls(page)).length === 0, JSON.stringify(s));
  await context.close();
  ({context, page, errors} = await open(browser, {stores: {UsagePanel: {muted: false, savedVolume: 100}}, vol: 65}));
  s = await st(page);
  check("first start, UsagePanel unmuted: unmuted, volume from Discord (65)", !s.muted && s.volume === 65 && (await calls(page)).length === 0, JSON.stringify(s));
  await context.close();
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function demoLook(browser) {
  const dir = path.join(SHOTS, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const viewport = {width: 1200, height: 640};
  const {context, page} = await open(browser, {video: true, viewport, boot: [["ControlsPanel", "cp"]], themes: THEMES(),
    stores: {ControlsPanel: {collapsed: false, x: 70, right: null, y: 40, h: 560, folds: {sound: true, themes: true}}}, wait: 600});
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
  const to = async (sel, steps = 12) => { const b = await page.locator(sel).boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, {steps}); return b; };
  const click = async sel => { await to(sel); await pause(150); await page.mouse.down(); await pause(60); await page.mouse.up(); };
  const drag = async (key, ...stops) => {
    const sel = `[data-theme-look="Frosted Glass"][data-look-key="${key}"]`;
    const b = await page.locator(sel).boundingBox(), y = b.y + b.height / 2;
    const v = await page.locator(sel).evaluate(i => (i.value - i.min) / (i.max - i.min));
    await page.mouse.move(b.x + 7 + v * (b.width - 14), y, {steps: 10}); await page.mouse.down();
    for (const s of stops) { await page.mouse.move(b.x + 7 + s * (b.width - 14), y, {steps: 16}); await pause(500); }
    await page.mouse.up();
  };
  await page.mouse.move(600, 360);
  await cap("Look: Frosted Glass style, previewed live"); await pause(1400);
  await cap("Accent gradient colour"); await to('[data-theme-look="Frosted Glass"][data-look-key="gradient-primary"]');
  await page.locator('[data-theme-look="Frosted Glass"][data-look-key="gradient-primary"]').evaluate(i => { i.value = "#e0508a"; i.dispatchEvent(new Event("input", {bubbles: true})); i.dispatchEvent(new Event("change", {bubbles: true})); }); await pause(1200);
  await cap("Background blur"); await drag("bg-blur", 0.0, 0.75, 0.25); await pause(400);
  await cap("Chat darkness"); await drag("middle-brightness", 0.2, 0.85, 0.6); await pause(300);
  await cap("Window roundness"); await drag("window-roundness", 0, 1, 0.42); await pause(300);
  await cap("Reset look: back to Frosted Glass defaults"); await click('.dc-reset[data-theme="Frosted Glass"]'); await pause(1600);
  await cap(""); await pause(300);
  await cdp.send("Page.stopScreencast");
  await context.close();
  if (frames.length < 2) throw new Error("no screencast frames");
  const lines = [];
  frames.forEach((f, i) => { lines.push("file '" + f.file + "'", "duration " + Math.max(0.01, (frames[i + 1] || {ts: f.ts + 0.3}).ts - f.ts).toFixed(3)); });
  lines.push("file '" + frames[frames.length - 1].file + "'");
  fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
  const out = path.join(SHOTS, PREFIX + "controls-look-demo.mp4");
  execFileSync(process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out], {cwd: dir, stdio: "inherit"});
  fs.rmSync(dir, {recursive: true, force: true});
  results.push(["PASS", "video saved (screencast + ffmpeg, " + Math.round(fs.statSync(out).size / 1024) + " KB)", out]);
}

// The shared row: header slots (Controls, Health, Usage from left) and the title-bar row with the sidebar hidden.
async function docking(browser) {
  const rect = (page, sel) => page.evaluate(s => { const n = document.querySelector(s); if (!n) return null; const b = n.getBoundingClientRect(); return {x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, width: b.width, height: b.height}; }, sel);
  const combos = [
    {name: "Controls alone", boot: [["ControlsPanel", "cp"]], want: {dc: 296}},
    {name: "Controls + Usage", boot: [["UsagePanel", "up"], ["ControlsPanel", "cp"]], want: {dc: 256, up: 296}},
    {name: "Controls + Health", boot: [["ControlsPanel", "cp"], ["HealthPanel", "hp"]], want: {dc: 256, hp: 296}},
    {name: "all three", boot: [["ControlsPanel", "cp"], ["HealthPanel", "hp"], ["UsagePanel", "up"]], want: {dc: 216, hp: 256, up: 296}},
    {name: "all three, started in the other order", boot: [["UsagePanel", "up"], ["HealthPanel", "hp"], ["ControlsPanel", "cp"]], want: {dc: 216, hp: 256, up: 296}},
  ];
  const bar = {"Controls alone": {dc: 180}, "Controls + Usage": {dc: 180, up: 210}, "Controls + Health": {dc: 180, hp: 210}, "all three": {dc: 180, hp: 210, up: 240}, "all three, started in the other order": {dc: 180, hp: 210, up: 240}};
  for (const combo of combos) {
    const {context, page, errors} = await open(browser, {boot: combo.boot, stores: {ControlsPanel: C, UsagePanel: C, HealthPanel: C}, wait: 1300});
    const sel = {dc: ".dc-root", hp: ".hp-root", up: ".up-root"};
    const got = {}, rects = [];
    for (const k of Object.keys(combo.want)) { const b = await rect(page, sel[k]); got[k] = b; rects.push(b); }
    const inv = await rect(page, "[class*=inviteButton_]");
    const ok = Object.entries(combo.want).every(([k, x]) => got[k] && Math.abs(got[k].x - x) <= 1 && Math.abs(got[k].y - 42) <= 1 && Math.abs(got[k].width - 32) <= 0.5);
    const clash = rects.some((a, i) => rects.some((b, j) => j > i && overlap(a, b))) || rects.some(a => overlap(a, inv));
    check("header, " + combo.name + ": " + Object.entries(combo.want).map(([k, x]) => k + " x" + x).join(", ") + ", y 42, no overlap", ok && !clash && errors.length === 0, JSON.stringify({got, errors}));
    if (combo.name === "all three") await shot(page, "controls-dock-three", ["#fake-header", ".dc-root", ".hp-root", ".up-root"], 16);
    await page.evaluate(() => document.documentElement.setAttribute("data-cv-nosidebar", ""));
    await page.waitForTimeout(1300);
    const want = bar[combo.name], gotBar = {}, barRects = [];
    for (const k of Object.keys(want)) { const b = await rect(page, sel[k]); gotBar[k] = b; barRects.push(b); }
    const okBar = Object.entries(want).every(([k, x]) => gotBar[k] && Math.abs(gotBar[k].x - x) <= 0.5 && Math.abs(gotBar[k].y - 4) <= 0.5 && Math.abs(gotBar[k].width - 24) <= 0.5);
    const clashBar = barRects.some((a, i) => barRects.some((b, j) => j > i && overlap(a, b)));
    check("title bar (sidebar hidden), " + combo.name + ": " + Object.entries(want).map(([k, x]) => k + " x" + x).join(", ") + ", 24 px (scaled 0.75), no overlap", okBar && !clashBar, JSON.stringify(gotBar));
    if (combo.name === "all three") await page.screenshot({path: path.join(SHOTS, PREFIX + "controls-titlebar-three.png"), clip: {x: 120, y: 0, width: 200, height: 40}});
    await context.close();
  }
  // one panel open: the others keep their slots (no shift while it is open), nothing overlaps
  const {context, page, errors} = await open(browser, {boot: [["ControlsPanel", "cp"], ["HealthPanel", "hp"], ["UsagePanel", "up"]], stores: {ControlsPanel: C, UsagePanel: {collapsed: false}, HealthPanel: C}, wait: 1300});
  const dc = await rect(page, ".dc-root"), hp = await rect(page, ".hp-root"), up = await rect(page, ".up-root");
  check("Usage open: Controls x216 and Health x256 keep their slots, no overlap between circles", Math.abs(dc.x - 216) <= 1 && Math.abs(hp.x - 256) <= 1 && !overlap(dc, hp), JSON.stringify({dc, hp, up}));
  await page.locator(".up-toggle").click(); await page.waitForTimeout(300);
  await page.locator(".dc-orb").click(); await page.waitForTimeout(1300);
  const hp2 = await rect(page, ".hp-root"), up2 = await rect(page, ".up-root");
  check("Controls open: Health x256 and Usage x296 unchanged", Math.abs(hp2.x - 256) <= 1 && Math.abs(up2.x - 296) <= 1, JSON.stringify({hp2, up2}));
  check("no page errors (docking)", errors.length === 0, errors.join("; "));
  await context.close();
}

// Regressions from the bug review: #8 (disconnect wrapper), #12 (double start), S3 (title bar at once, full-size cards),
// HealthPanel #3 (disable + enable renders again), and the hidden-window tick.
async function fixes(browser) {
  const three = [["ControlsPanel", "cp"], ["HealthPanel", "hp"], ["UsagePanel", "up"]];
  // DM view (no server header): nothing resizes when the sidebar hides, so only the attribute observer can move the circles at once
  let {context, page, errors} = await open(browser, {boot: three, header: false, stores: {ControlsPanel: C, UsagePanel: C, HealthPanel: C}, wait: 1300});
  const card = async (k) => { const o = await page.locator("." + k + "-orb").boundingBox(); await page.mouse.move(o.x + o.width / 2, o.y + o.height / 2); await page.waitForTimeout(320);
    const r = await page.evaluate(k => { const c = document.querySelector("." + k + "-card").getBoundingClientRect(), o = document.querySelector("." + k + "-orb").getBoundingClientRect(); return {w: Math.round(c.width), h: Math.round(c.height), top: Math.round(c.top), mid: Math.round(c.left + c.width / 2), orbMid: Math.round(o.left + o.width / 2), orbBottom: Math.round(o.bottom)}; }, k);
    await page.mouse.move(800, 600); await page.waitForTimeout(250); return r; };
  const header = {}; for (const k of ["dc", "hp", "up"]) header[k] = await card(k);
  await page.evaluate(() => document.documentElement.setAttribute("data-cv-nosidebar", ""));
  await page.waitForTimeout(80); // well under the 1 s dock check
  const quick = await page.evaluate(() => ["dc", "hp", "up"].map(k => { const b = document.querySelector("." + k + "-root").getBoundingClientRect(); return [k, Math.round(b.x), Math.round(b.y), Math.round(b.width)]; }));
  check("S3 hiding the sidebar in a DM (no server header) moves the three circles into the title bar at once (no 1 s wait)", JSON.stringify(quick) === JSON.stringify([["dc", 180, 4, 24], ["hp", 210, 4, 24], ["up", 240, 4, 24]]), JSON.stringify(quick));
  const bar = {}; for (const k of ["dc", "hp", "up"]) bar[k] = await card(k);
  const full = ["dc", "hp", "up"].every(k => Math.abs(bar[k].w - header[k].w) <= 1 && Math.abs(bar[k].h - header[k].h) <= 1 && bar[k].top - bar[k].orbBottom === 8 && Math.abs(bar[k].mid - bar[k].orbMid) <= 1);
  check("S3 in the title bar the hover cards keep their full size, 8 px below the 24 px circle and centred on it", full, JSON.stringify({header, bar}));
  await page.evaluate(() => document.documentElement.removeAttribute("data-cv-nosidebar"));
  await page.waitForTimeout(80);
  const back = await page.evaluate(() => Math.round(document.querySelector(".up-root").getBoundingClientRect().width));
  check("S3 showing the sidebar again: back to 32 px circles at once", back === 32, back);
  // HealthPanel #3: disable + enable on the same instance with unchanged data renders the panel again
  const hp = await page.evaluate(() => { const i = window.__addons.HealthPanel.instance; i.stop(); i.start(); const r = document.querySelector(".hp-root"); return {kids: r ? r.children.length : -1, collapsed: !!r && r.classList.contains("hp-collapsed"), orb: !!document.querySelector(".hp-orb")}; });
  check("HealthPanel #3 disable + enable (same data): the circle is drawn again, not an empty box", hp.kids > 0 && hp.collapsed && hp.orb, JSON.stringify(hp));
  // #12: start() twice on each, then stop(): one root while running; nothing left, browser functions restored
  const twice = await page.evaluate(() => {
    const out = {};
    for (const [name, k] of [["ControlsPanel", "dc"], ["HealthPanel", "hp"], ["UsagePanel", "up"]]) { const i = window.__addons[name].instance; i.start(); out[k] = document.querySelectorAll("." + k + "-root").length; }
    for (const name of ["UsagePanel", "HealthPanel", "ControlsPanel"]) window.__addons[name].instance.stop();
    out.left = document.querySelectorAll(".dc-root, .hp-root, .up-root").length;
    return out;
  });
  await page.waitForTimeout(1600); // ControlsPanel hands its hooks back after a grace period
  const natives = await page.evaluate(() => [HTMLMediaElement.prototype.play, AudioNode.prototype.connect, AudioNode.prototype.disconnect].map(f => /native code/.test(String(f))));
  check("#12 start() twice then stop() (Controls, Health, Usage): one panel each while running, none after, browser audio functions restored", twice.dc === 1 && twice.hp === 1 && twice.up === 1 && twice.left === 0 && natives.every(Boolean), JSON.stringify({twice, natives}));
  check("no page errors (fixes)", errors.length === 0, errors.join("; "));
  await context.close();
  // #8: a node connected straight to the destination before ControlsPanel started can still be disconnected from it
  ({context, page, errors} = await open(browser, {boot: []}));
  const dis = await page.evaluate(() => {
    const ctx = new AudioContext(), early = ctx.createOscillator();
    early.connect(ctx.destination);                       // before the hooks
    const i = window.startPlugin("ControlsPanel", "cp");
    const gainsBefore = i.audioHooks.gains.size;
    let threw = null; try { early.disconnect(ctx.destination); } catch (e) { threw = e.name; }
    const late = ctx.createOscillator(); late.connect(ctx.destination); // through our gain node
    let threwLate = null; try { late.disconnect(ctx.destination); } catch (e) { threwLate = e.name; }
    const gainsAfter = i.audioHooks.gains.size;
    let threwNever = null; try { ctx.createOscillator().disconnect(ctx.destination); } catch (e) { threwNever = e.name; } // never connected: the browser's own error
    return {threw, threwLate, gainsBefore, gainsAfter, threwNever};
  });
  check("#8 disconnect(destination) works for nodes connected before the hooks and through them; never creates gain nodes; unconnected nodes get the browser's own error", dis.threw === null && dis.threwLate === null && dis.gainsBefore === 0 && dis.gainsAfter === 1 && dis.threwNever === "InvalidAccessError", JSON.stringify(dis));
  // hidden window: the 1 s tick only re-checks the audio hooks
  const tick = await page.evaluate(() => {
    const i = window.__addons.ControlsPanel.instance; let look = 0, dock = 0;
    const a = i.applyLook.bind(i), w = i.watchDock.bind(i); i.applyLook = () => { look++; a(); }; i.watchDock = () => { dock++; w(); };
    Object.defineProperty(document, "hidden", {configurable: true, get: () => true}); i.tick(); i.tick();
    const hidden = [look, dock];
    Object.defineProperty(document, "hidden", {configurable: true, get: () => false}); i.tick();
    return {hidden, visible: [look - hidden[0], dock - hidden[1]]};
  });
  check("hygiene: while the window is hidden the 1 s tick skips the Look and dock work (audio hooks still checked)", JSON.stringify(tick) === '{"hidden":[0,0],"visible":[1,1]}', JSON.stringify(tick));
  check("no page errors (#8)", errors.length === 0, errors.join("; "));
  await context.close();
}

// ---- Themes section (1.2.0+) --------------------------------------------------------------------------------------
const NEBULA_CSS = `:root {
  --background-blur: 6px;
  --brand-accent: #44aaee;
  --card-tint: rgb(30, 40, 60);
  --panel-opacity: 0.75;
  --glow-angle: 135deg;
  --content-width: 85%;
  --line-scale: 1.5;
  --border-radius: 12px;
  --shadow-color: rgba(10, 20, 30, 0.5);
  --badge-hue: hsl(180, 60%, 50%);
  --header-pad: 16px;
  --sidebar-gap: 8px;
  --overflow-var-13: 20px;
  --overflow-var-14: #ff00ff;
  --ignored-url: url('https://example.invalid/a.png');
  --ignored-ref: var(--brand-accent);
}
#fake-chat { color: var(--brand-accent); padding-top: var(--background-blur); }`;

const THEMES = () => [
  {id: "Frosted Glass", name: "Frosted Glass", author: "Gibbu#1211 (rebuilt for current Discord)", version: FG_VERSION, on: true, css: noImports(FG_THEME_FILE)},
  {id: "Nebula Custom", name: "Nebula Custom", author: "Tester", version: "1.0.0", on: false, css: NEBULA_CSS},
];
const OPEN = extra => ({ControlsPanel: Object.assign({collapsed: false, x: 900, y: 60, right: null, h: 760}, extra || {}), UsagePanel: C, HealthPanel: C});
const themeRows = page => page.evaluate(() => [...document.querySelectorAll(".dc-theme")].map(b => ({name: b.querySelector(".dc-theme-name").textContent, meta: (b.querySelector(".dc-theme-meta") || {}).textContent || "", on: b.getAttribute("aria-checked") === "true", role: b.getAttribute("role")})));
const lookState = page => page.evaluate(() => {
  const styleText = (document.getElementById("dc-look-style") || {}).textContent || "";
  return {
    note: (document.querySelector(".dc-look-note") || {}).textContent || "",
    style: !!document.getElementById("dc-look-style"),
    styleText,
    fgCtrls: document.querySelectorAll('[data-theme-look="Frosted Glass"]').length,
    nebulaCtrls: document.querySelectorAll('[data-theme-look="Nebula Custom"]').length,
  };
});

async function themesTests(browser) {
  const fgLooks = {"Frosted Glass": {"gradient-primary": "#e04060", "bg-blur": 12}};
  let {context, page, errors} = await open(browser, {themes: THEMES(), stores: OPEN({looks: fgLooks}), wait: 600});
  let rows = await themeRows(page);
  check("themes: every installed theme listed by name with author · version, a switch each, Frosted Glass on",
    JSON.stringify(rows.map(r => [r.name, r.on])) === JSON.stringify([["Frosted Glass", true], ["Nebula Custom", false]]) &&
    rows[0].meta === "Gibbu#1211 (rebuilt for current Discord) · v" + FG_VERSION && rows[1].meta === "Tester · v1.0.0" && rows.every(r => r.role === "switch"),
    JSON.stringify(rows));
  let ls = await lookState(page);
  check("Frosted Glass on: Look active (its 9 controls rendered and saved overrides written)",
    !ls.note && ls.fgCtrls === 9 && ls.style && /--gradient-primary:\s*224, 64, 96/.test(ls.styleText) && /--background-image-blur:\s*12px/.test(ls.styleText),
    JSON.stringify(ls));
  await page.screenshot({path: path.join(TSHOTS, PREFIX + "themes-frosted-on.png"), clip: await clipOf(page)});
  await page.locator('.dc-theme[data-theme="Nebula Custom"]').click();
  await page.waitForTimeout(100);
  rows = await themeRows(page);
  const calls = await page.evaluate(() => window.__themeCalls.slice());
  const clash = await page.evaluate(() => !!document.querySelector('.dc-section[aria-label="Themes"] .dc-note'));
  check("switch on: calls BdApi.Themes.enable, the switch shows on at once, a note says several themes can clash",
    rows[1].on && JSON.stringify(calls) === '[["enable","Nebula Custom"]]' && clash, JSON.stringify({rows, calls}));
  await page.locator('.dc-theme[data-theme="Frosted Glass"]').click();
  await page.waitForTimeout(100);
  ls = await lookState(page);
  check("Frosted Glass off (Nebula Custom on): Look swaps to Nebula Custom's auto-detected controls and drops Frosted Glass's style",
    !ls.note && ls.fgCtrls === 0 && ls.nebulaCtrls === 12 && !ls.style, JSON.stringify(ls));
  await page.screenshot({path: path.join(TSHOTS, PREFIX + "themes-frosted-off.png"), clip: await clipOf(page)});
  // readability: the panel keeps its own colours under Frosted Glass's own CSS
  await page.evaluate(() => { window.externalTheme("Nebula Custom", false); window.externalTheme("Frosted Glass", true); });
  await page.waitForTimeout(1200);
  const readable = await page.evaluate(() => {
    const lum = c => { const m = c.match(/[\d.]+/g).map(Number); const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
    const bg = 0.0095; // the panel's own background (#13191f..#0a0d11), drawn by .dc-root itself
    const ratio = sel => { const n = document.querySelector(sel); return n ? Math.round(((lum(getComputedStyle(n).color) + 0.05) / (bg + 0.05)) * 10) / 10 : 0; };
    const root = getComputedStyle(document.querySelector(".dc-root"));
    return {name: ratio(".dc-theme-name"), meta: ratio(".dc-theme-meta"), label: ratio(".dc-look-label"), mute: ratio(".dc-mute-main"), bg: /linear-gradient/.test(root.backgroundImage), size: root.fontSize};
  });
  check("readable under Frosted Glass's own CSS: text contrast ≥ 4.5 (names, labels, mute) and ≥ 3 (muted meta), own background and size kept",
    readable.name >= 4.5 && readable.label >= 4.5 && readable.mute >= 4.5 && readable.meta >= 3 && readable.bg && readable.size === "12px", JSON.stringify(readable));
  // external change (BetterDiscord's settings) shows up on the next tick; Frosted Glass back on brings Look back
  rows = await themeRows(page);
  ls = await lookState(page);
  const knobs = await page.evaluate(() => [...document.querySelectorAll(".dc-theme .dc-switch")].map(n => getComputedStyle(n, "::after").transform));
  check("changed in BetterDiscord's own settings: switches follow within a second (existing tick), knobs drawn in place; Frosted Glass back on → Look writes again",
    rows.map(r => r.on).join() === "true,false" && knobs[0] !== "none" && knobs[1] === "none" && ls.fgCtrls === 9 && ls.style && /--gradient-primary:\s*224, 64, 96/.test(ls.styleText),
    JSON.stringify({rows: rows.map(r => r.on), knobs, ls}));
  await page.locator('.dc-section[aria-label="Themes"] .dc-section-head').click();
  const summary = await page.locator('.dc-section[aria-label="Themes"] .dc-section-summary').innerText();
  check("folded Themes shows which are on ('Frosted Glass'); no new timers or observers for themes",
    summary === "Frosted Glass" && !/setInterval|MutationObserver/.test(SRC.cp.slice(SRC.cp.indexOf("    themes() {"), SRC.cp.indexOf("    // Look: per-theme"))),
    JSON.stringify({summary}));
  check("no page errors (themes)", errors.length === 0, errors.join("; "));
  await context.close();

  // Default size with Frosted Glass installed: Sound, Themes and Look fit at 1600x900 without inner scroll
  ({context, page, errors} = await open(browser, {themes: [THEMES()[0]], stores: {ControlsPanel: {collapsed: false, y: 40}, UsagePanel: C, HealthPanel: C}, wait: 500}));
  const fit = await page.evaluate(() => { const b = document.querySelector(".dc-body"), r = document.querySelector(".dc-root").getBoundingClientRect(); return {scroll: b.scrollHeight - b.clientHeight, top: Math.round(r.top), bottom: Math.round(r.bottom), H: innerHeight}; });
  check("default size with Frosted Glass listed: Sound, Themes and Look fit at 1600x900 (no inner scroll), inside the window", fit.scroll <= 1 && fit.top >= 8 && fit.bottom <= fit.H - 8, JSON.stringify(fit));
  await context.close();

  // Zero themes installed
  ({context, page, errors} = await open(browser, {themes: [], stores: OPEN({looks: fgLooks}), wait: 500}));
  const none = await page.evaluate(() => ({note: (document.querySelector('.dc-section[aria-label="Themes"] .dc-note') || {}).textContent, rows: document.querySelectorAll(".dc-theme").length,
    lookControls: document.querySelectorAll('.dc-section[aria-label="Look"] input, .dc-section[aria-label="Look"] .dc-look-toggle').length}));
  ls = await lookState(page);
  check("zero themes installed: a plain note, no rows; Look shows a one-line note, no controls and writes nothing",
    none.rows === 0 && /No themes installed/.test(none.note) && /Turn on a theme/.test(ls.note) && none.lookControls === 0 && !ls.style && errors.length === 0, JSON.stringify({none, ls}));
  await context.close();

  // No BdApi.Themes (older BetterDiscord)
  ({context, page, errors} = await open(browser, {stores: OPEN({looks: fgLooks}), wait: 500}));
  const noApi = await page.evaluate(() => ({note: (document.querySelector('.dc-section[aria-label="Themes"] .dc-note') || {}).textContent}));
  ls = await lookState(page);
  check("no BdApi.Themes (older BetterDiscord): Themes and Look say so, Look writes nothing",
    /not available/.test(noApi.note) && /not available/.test(ls.note) && !ls.style && errors.length === 0, JSON.stringify({noApi, ls}));
  await context.close();
}

// ---- Per-theme Look controls (Frosted Glass + generic fallback + legacy saved config) -----------------------------
const FG_PROBES = [
  {key: "gradient-primary", type: "color", value: "#e04060", vars: ["--gradient-primary"], probe: "#probe-fg-grad", prop: "backgroundImage"},
  {key: "gradient-secondary", type: "color", value: "#2090d0", vars: ["--gradient-secondary"], probe: "#probe-fg-grad", prop: "backgroundImage"},
  {key: "link-colour", type: "color", value: "#44dd88", vars: ["--link-colour"], probe: "#probe-fg-link", prop: "color"},
  {key: "bg-blur", type: "range", value: "14", vars: ["--background-image-blur"], probe: "#probe-fg-blur", prop: "backdropFilter"},
  {key: "middle-brightness", type: "range", value: "35", vars: ["--middle-brightness"], probe: "#probe-fg-mid", prop: "backgroundColor"},
  {key: "left-brightness", type: "range", value: "50", vars: ["--left-brightness"], probe: "#probe-fg-left", prop: "backgroundColor"},
  {key: "window-padding", type: "range", value: "32", vars: ["--window-padding"], probe: "#probe-fg-win", prop: "paddingTop"},
  {key: "window-roundness", type: "range", value: "18", vars: ["--window-roundness"], probe: "#probe-fg-win", prop: "borderTopLeftRadius"},
  {key: "bg-image", type: "url", value: "https://example.invalid/custom-bg.jpg", vars: ["--background-image"], probe: "#probe-fg-img", prop: "backgroundImage"},
];

async function themeLookTests(browser) {
  const readProbe = (page, vars, probe, prop) => page.evaluate(({vars, probe, prop}) => {
    const root = getComputedStyle(document.documentElement);
    const el = document.querySelector(probe);
    return {vars: vars.map(v => root.getPropertyValue(v).trim()), vis: el ? getComputedStyle(el)[prop] : null};
  }, {vars, probe, prop});

  const setCtrl = async (page, themeId, c) => {
    if (c.type === "toggle") {
      await page.locator(`.dc-look-toggle[data-theme="${themeId}"][data-look-key="${c.key}"]`).click();
    } else {
      await page.locator(`[data-theme-look="${themeId}"][data-look-key="${c.key}"]`).fill(String(c.value));
    }
    await page.waitForTimeout(40);
  };

  // 1. Frosted Glass: load real local CSS, test EVERY control (var + visible prop), live drag, hot reload, reset, folding, short window.
  let {context, page, errors} = await open(browser, {
    themes: THEMES(),
    stores: {ControlsPanel: {collapsed: false, x: 960, y: 40, right: null, h: 780, folds: {sound: true}}},
    wait: 400,
  });
  const count = await page.evaluate(() => document.querySelectorAll('[data-theme-look="Frosted Glass"]').length);
  const styleAtDef = await page.evaluate(() => !!document.getElementById("dc-look-style"));
  check(`Frosted Glass: all ${FG_PROBES.length} schema controls rendered, nothing written at defaults`, count === FG_PROBES.length && !styleAtDef, JSON.stringify({count, styleAtDef}));
  const bad = [];
  for (const c of FG_PROBES) {
    const before = await readProbe(page, c.vars, c.probe, c.prop);
    await setCtrl(page, "Frosted Glass", c);
    const after = await readProbe(page, c.vars, c.probe, c.prop);
    const varsChanged = c.vars.every((_, i) => after.vars[i] !== before.vars[i] && after.vars[i] !== "");
    const visChanged = after.vis !== before.vis;
    if (!varsChanged || !visChanged) bad.push({key: c.key, before, after});
  }
  check("Frosted Glass: every control changes its computed CSS variable(s) and visible property", bad.length === 0, JSON.stringify(bad));
  await page.locator('[data-theme-look="Frosted Glass"][data-look-key="bg-image"]').fill("javascript:alert(1)");
  await page.waitForTimeout(40);
  const afterBad = await page.evaluate(() => (document.getElementById("dc-look-style") || {}).textContent || "");
  await page.locator('[data-theme-look="Frosted Glass"][data-look-key="bg-image"]').fill("");
  await page.waitForTimeout(40);
  const afterEmpty = await page.evaluate(() => (document.getElementById("dc-look-style") || {}).textContent || "");
  await page.locator('[data-theme-look="Frosted Glass"][data-look-key="bg-image"]').fill("https://example.invalid/custom-bg.jpg");
  await page.waitForTimeout(40);
  check("Frosted Glass: Background picture rejects non-http(s) URLs and empty reverts to default",
    !/javascript:/.test(afterBad) && /example\.invalid\/custom-bg\.jpg/.test(afterBad) && !/--background-image:/.test(afterEmpty),
    JSON.stringify({afterBad, afterEmpty}));
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await page.screenshot({path: path.join(SHOTS, PREFIX + "frosted-glass.png"), clip: {x: 340, y: 20, width: 920, height: 820}});

  // Live preview while dragging a slider, and a slider drag never moves the panel
  const beforeBox = await page.locator(".dc-root").boundingBox();
  const sb = await page.locator('[data-theme-look="Frosted Glass"][data-look-key="bg-blur"]').boundingBox();
  await page.mouse.move(sb.x + sb.width * 0.7, sb.y + sb.height / 2); await page.mouse.down();
  await page.mouse.move(sb.x + sb.width * 0.3, sb.y + sb.height / 2, {steps: 6});
  const midBlur = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--background-image-blur").trim());
  await page.mouse.move(sb.x + sb.width * 0.9, sb.y + sb.height / 2, {steps: 6}); await page.mouse.up();
  const afterBox = await page.locator(".dc-root").boundingBox();
  const finBlur = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--background-image-blur").trim());
  check("Frosted Glass: dragging a slider previews live (property changes before mouse release)",
    parseInt(midBlur, 10) < 10 && parseInt(finBlur, 10) > 14, JSON.stringify({midBlur, finBlur}));
  check("a slider drag does not move the panel", near(beforeBox, afterBox, 0.5), JSON.stringify({beforeBox, afterBox}));

  // Wait for debounced save, then hot-reload plugin (stop + start) and verify persistence (stays through stop() too).
  await page.waitForTimeout(1150);
  const preRestart = await page.evaluate(() => ({style: (document.getElementById("dc-look-style") || {}).textContent || "", looks: window.__store.ControlsPanel.state.looks}));
  const midStop = await page.evaluate(() => { window.stopPlugin("ControlsPanel"); return (document.getElementById("dc-look-style") || {}).textContent || ""; });
  await page.evaluate(() => window.startPlugin("ControlsPanel", "cp"));
  await page.waitForTimeout(1700);
  const postRestart = await page.evaluate(() => ({style: (document.getElementById("dc-look-style") || {}).textContent || "", looks: window.__addons.ControlsPanel.instance.state.looks}));
  check("Frosted Glass: per-theme look stays through stop() and persists across hot reload (including after 1.5 s window)",
    preRestart.style.length > 0 && midStop === preRestart.style && preRestart.style === postRestart.style && same(preRestart.looks, postRestart.looks),
    JSON.stringify({preRestart, midStop, postRestart}));

  // Reset look removes Frosted Glass variables and puts controls back to defaults.
  await page.locator('.dc-reset[data-theme="Frosted Glass"]').click();
  await page.waitForTimeout(80);
  const afterReset = await page.evaluate(() => ({
    style: !!document.getElementById("dc-look-style"),
    idle: !!document.querySelector('.dc-reset[data-theme="Frosted Glass"].dc-reset-idle'),
    savedEntry: (window.__store.ControlsPanel.state.looks || {})["Frosted Glass"] || null,
  }));
  check("Frosted Glass: Reset look clears its variables, resets button to idle and clears saved overrides",
    !afterReset.style && afterReset.idle && afterReset.savedEntry === null && errors.length === 0, JSON.stringify(afterReset));

  // Section folding & short window scrolling
  await page.locator('.dc-section-head[data-fold="look"]').click();
  const folded = await page.evaluate(() => ({rows: document.querySelectorAll(".dc-look-row").length, summary: (document.querySelector('[data-fold="look"] .dc-section-summary') || {}).textContent}));
  const sf = await page.evaluate(() => ({mute: document.querySelectorAll(".dc-mute").length, summary: (document.querySelector('[data-fold="sound"] .dc-section-summary') || {}).textContent}));
  check("sections fold from their headers (summary shown, saved)",
    folded.rows === 0 && folded.summary === "Frosted Glass" && sf.mute === 0 && sf.summary === "80 %" && same((await saved(page)).folds, {sound: true, look: true}),
    JSON.stringify({folded, sf}));
  await page.locator('.dc-section-head[data-fold="look"]').click();
  await page.locator('.dc-section-head[data-fold="sound"]').click();
  await page.setViewportSize({width: 1000, height: 480}); await page.waitForTimeout(200);
  const small = await page.locator(".dc-root").boundingBox();
  const sc = await page.evaluate(() => { const b = document.querySelector(".dc-body"); return {scroll: b.scrollHeight, client: b.clientHeight, overflow: getComputedStyle(b).overflowY}; });
  check("short window: panel inside it, body scrolls", small.y >= 8 - 0.5 && small.y + small.height <= 480 - 8 + 1 && sc.scroll > sc.client && sc.overflow === "auto", JSON.stringify({small, sc}));
  await context.close();

  // 2. Legacy saved config: old ClearVision `look` keys + removed themes' `looks` entries + Frosted Glass `looks`.
  //    Must not throw, must preserve Frosted Glass values, must not write vars for disabled/removed themes, must not delete saved keys.
  const legacyLook = {palette: "ember", accent: "#e85d75", glow: 55, motion: 3, shade: 120, tint: 40, width: 1050};
  const legacyLooks = {
    "Frosted Glass": {"gradient-primary": "#e04060", "bg-blur": 12, "middle-brightness": 45},
    "Dark Matter": {"accent": "#ff5500", "avatar-size": 44},
    "Discord+": {"accent": "#22aa88", "radius-ui": 18},
    "Translucence": {"app-radius": 16, "glass-border": false},
  };
  ({context, page, errors} = await open(browser, {
    themes: THEMES(),
    stores: {ControlsPanel: {collapsed: false, x: 960, y: 40, right: null, h: 780, folds: {sound: true}, look: legacyLook, looks: legacyLooks}},
    wait: 400,
  }));
  const legInit = await page.evaluate(() => ({
    style: (document.getElementById("dc-look-style") || {}).textContent || "",
    palette: document.documentElement.getAttribute("data-cv-palette"),
    state: JSON.parse(JSON.stringify(window.__addons.ControlsPanel.instance.state)),
  }));
  check("legacy saved config: loads without errors, applies Frosted Glass only, writes no ClearVision or removed-theme vars",
    errors.length === 0 && legInit.palette === null &&
    /--gradient-primary:\s*224, 64, 96/.test(legInit.style) && /--background-image-blur:\s*12px/.test(legInit.style) && /--middle-brightness:\s*0\.45/.test(legInit.style) &&
    !/--main-color|--cv-|--accent:|--avatar-size|--dplus-|--app-radius|--popout-shadow-border/.test(legInit.style),
    JSON.stringify({errors, legInit}));
  // Tweak Frosted Glass and save: old ClearVision `look` and other themes' `looks` keys must remain intact in saved storage.
  await setCtrl(page, "Frosted Glass", {key: "window-roundness", type: "range", value: "16"});
  await page.waitForTimeout(1150);
  const legSaved = await saved(page);
  check("legacy saved config: saving Frosted Glass changes keeps old look and other themes' looks keys intact",
    same(legSaved.look, legacyLook) &&
    same(legSaved.looks["Dark Matter"], legacyLooks["Dark Matter"]) &&
    same(legSaved.looks["Discord+"], legacyLooks["Discord+"]) &&
    same(legSaved.looks["Translucence"], legacyLooks["Translucence"]) &&
    legSaved.looks["Frosted Glass"]["window-roundness"] === 16 && legSaved.looks["Frosted Glass"]["bg-blur"] === 12,
    JSON.stringify(legSaved));
  // Resetting Frosted Glass only clears Frosted Glass, never deletes legacy keys.
  await page.locator('.dc-reset[data-theme="Frosted Glass"]').click();
  await page.waitForTimeout(80);
  const legAfterReset = await saved(page);
  check("legacy saved config: resetting Frosted Glass keeps old look and other themes' looks keys intact",
    !legAfterReset.looks["Frosted Glass"] &&
    same(legAfterReset.look, legacyLook) &&
    same(legAfterReset.looks["Dark Matter"], legacyLooks["Dark Matter"]) &&
    same(legAfterReset.looks["Discord+"], legacyLooks["Discord+"]) &&
    same(legAfterReset.looks["Translucence"], legacyLooks["Translucence"]),
    JSON.stringify(legAfterReset));
  await context.close();

  // 3. Switch A -> B swaps controls and removes A's variables; Frosted Glass values untouched after using another theme;
  //    two themes on shows subheadings; none on shows note; stop() leaves nothing behind.
  const fgSaved = {"gradient-primary": "#e04060", "bg-blur": 16, "link-colour": "#ffaa00"};
  ({context, page, errors} = await open(browser, {
    themes: THEMES(),
    stores: {ControlsPanel: {collapsed: false, x: 960, y: 40, right: null, h: 780, folds: {sound: true}, looks: {"Frosted Glass": fgSaved}}},
    wait: 400,
  }));
  const fgState = await page.evaluate(() => ({
    style: (document.getElementById("dc-look-style") || {}).textContent || "",
  }));
  // Switch A (Frosted Glass) -> B (Nebula Custom) via Themes switches.
  await page.locator('.dc-theme[data-theme="Nebula Custom"]').click();
  await page.locator('.dc-theme[data-theme="Frosted Glass"]').click();
  await page.waitForTimeout(80);
  await setCtrl(page, "Nebula Custom", {key: "background-blur", type: "range", value: "18"});
  const nbState = await page.evaluate(() => ({
    style: (document.getElementById("dc-look-style") || {}).textContent || "",
    nbCtrls: document.querySelectorAll('[data-theme-look="Nebula Custom"]').length,
    fgCtrls: document.querySelectorAll('[data-theme-look="Frosted Glass"]').length,
  }));
  check("switch A -> B (Frosted Glass -> Nebula Custom): swaps controls, removes A's variables, applies B's variables (no leak)",
    /--background-image-blur:\s*16px/.test(fgState.style) &&
    nbState.nbCtrls === 12 && nbState.fgCtrls === 0 && /--background-blur:\s*18px/.test(nbState.style) && !/--background-image-blur/.test(nbState.style) && !/--link-colour/.test(nbState.style),
    JSON.stringify({fgState, nbState}));

  // External switch via BetterDiscord settings: Nebula Custom -> Frosted Glass on the 1 s tick.
  await page.evaluate(() => { window.externalTheme("Nebula Custom", false); window.externalTheme("Frosted Glass", true); });
  await page.waitForTimeout(1250);
  const backFg = await page.evaluate(() => ({
    style: (document.getElementById("dc-look-style") || {}).textContent || "",
    looks: window.__addons.ControlsPanel.instance.state.looks["Frosted Glass"],
    fgCtrls: document.querySelectorAll('[data-theme-look="Frosted Glass"]').length,
  }));
  check("Frosted Glass values untouched after using Nebula Custom (external switch on 1 s tick)",
    backFg.fgCtrls === 9 && same(backFg.looks, fgSaved) &&
    /--gradient-primary:\s*224, 64, 96/.test(backFg.style) && /--background-image-blur:\s*16px/.test(backFg.style) && !/--background-blur:/.test(backFg.style),
    JSON.stringify(backFg));

  // Two themes on at once: Frosted Glass + Nebula Custom -> subheadings + both themes' variables active + separate resets.
  await page.locator('.dc-theme[data-theme="Nebula Custom"]').click();
  await page.waitForTimeout(80);
  await setCtrl(page, "Nebula Custom", {key: "brand-accent", type: "color", value: "#ee4488"});
  const twoOn = await page.evaluate(() => ({
    heads: [...document.querySelectorAll(".dc-look-subhead")].map(n => n.textContent),
    resets: document.querySelectorAll(".dc-reset").length,
    style: (document.getElementById("dc-look-style") || {}).textContent || "",
  }));
  check("two themes on (Frosted Glass + Nebula Custom): both rendered under theme-name subheadings, separate Reset buttons, both themes' vars applied",
    same(twoOn.heads, ["Frosted Glass", "Nebula Custom"]) && twoOn.resets === 2 &&
    /--gradient-primary:\s*224, 64, 96/.test(twoOn.style) && /--background-blur:\s*18px/.test(twoOn.style) && /--brand-accent:\s*#ee4488/.test(twoOn.style),
    JSON.stringify(twoOn));
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await page.screenshot({path: path.join(SHOTS, PREFIX + "two-themes.png"), clip: {x: 340, y: 20, width: 920, height: 820}});

  // Reset Nebula Custom alone: leaves Frosted Glass intact!
  await page.locator('.dc-reset[data-theme="Nebula Custom"]').click();
  await page.waitForTimeout(60);
  const afterNbReset = await page.evaluate(() => ({
    style: (document.getElementById("dc-look-style") || {}).textContent || "",
    fgLook: window.__addons.ControlsPanel.instance.state.looks["Frosted Glass"],
  }));
  check("per-theme reset with two themes on: resets Nebula Custom only, Frosted Glass stays untouched",
    !/--background-blur:/.test(afterNbReset.style) && !/--brand-accent:/.test(afterNbReset.style) && /--gradient-primary:\s*224, 64, 96/.test(afterNbReset.style) && same(afterNbReset.fgLook, fgSaved),
    JSON.stringify(afterNbReset));

  // None on: turning off both shows one-line note, removes style.
  await page.locator('.dc-theme[data-theme="Frosted Glass"]').click();
  await page.locator('.dc-theme[data-theme="Nebula Custom"]').click();
  await page.waitForTimeout(80);
  const noneOn = await page.evaluate(() => ({
    note: (document.querySelector(".dc-look-note") || {}).textContent || "",
    ctrls: document.querySelectorAll('.dc-section[aria-label="Look"] input, .dc-section[aria-label="Look"] .dc-reset').length,
    style: !!document.getElementById("dc-look-style"),
  }));
  check("none on: Look shows a one-line note, zero controls and no style element",
    /Turn on a theme/.test(noneOn.note) && noneOn.ctrls === 0 && !noneOn.style, JSON.stringify(noneOn));

  // stop() keeps style during handover window and leaves nothing behind after handover.
  await page.locator('.dc-theme[data-theme="Frosted Glass"]').click();
  await page.waitForTimeout(80);
  const beforeStop = await page.evaluate(() => (document.getElementById("dc-look-style") || {}).textContent || "");
  const duringStop = await page.evaluate(() => { window.stopPlugin("ControlsPanel"); return (document.getElementById("dc-look-style") || {}).textContent || ""; });
  await page.waitForTimeout(1700);
  const afterStop = await page.evaluate(() => ({
    roots: document.querySelectorAll(".dc-root").length,
    pluginStyle: !!document.getElementById("bd-style-ControlsPanel"),
    lookStyle: !!document.getElementById("dc-look-style"),
  }));
  check("stop() with customized Frosted Glass keeps style during handover window, then leaves nothing behind",
    /--background-image-blur:\s*16px/.test(beforeStop) && duringStop === beforeStop && afterStop.roots === 0 && !afterStop.pluginStyle && !afterStop.lookStyle && errors.length === 0,
    JSON.stringify({beforeStop, duringStop, afterStop, errors}));
  await context.close();

  // 4. Generic fallback on a made-up theme (>12 vars, colour/px/%/deg/number, --background-blur label) + empty fallback theme.
  const emptyCss = `:root { --only-bg: url('https://example.invalid/x.png'); --ref: var(--other); }`;
  ({context, page, errors} = await open(browser, {
    themes: [
      {id: "Nebula Custom", name: "Nebula Custom", author: "Tester", version: "1.0.0", on: true, css: NEBULA_CSS},
      {id: "Minimal Empty", name: "Minimal Empty", author: "Tester", version: "1.0.0", on: false, css: emptyCss},
    ],
    stores: {ControlsPanel: {collapsed: false, x: 960, y: 40, right: null, h: 780, folds: {sound: true}}},
    wait: 400,
  }));
  const fb = await page.evaluate(() => {
    const labels = [...document.querySelectorAll('.dc-section[aria-label="Look"] .dc-look-label')].map(n => n.textContent);
    const colors = document.querySelectorAll('.dc-section[aria-label="Look"] input[type="color"]').length;
    const ranges = document.querySelectorAll('.dc-section[aria-label="Look"] input[type="range"]').length;
    return {labels, colors, ranges, total: colors + ranges};
  });
  check("fallback theme: caps at 12 controls, offers colour pickers and sliders, formats '--background-blur' -> 'Background blur'",
    fb.total === 12 && fb.colors === 4 && fb.ranges === 8 && fb.labels[0] === "Background blur" && fb.labels[1] === "Brand accent" && !fb.labels.includes("Overflow var 13"),
    JSON.stringify(fb));
  const fbBefore = await page.evaluate(() => ({
    blur: getComputedStyle(document.documentElement).getPropertyValue("--background-blur").trim(),
    accent: getComputedStyle(document.documentElement).getPropertyValue("--brand-accent").trim(),
    pad: getComputedStyle(document.getElementById("fake-chat")).paddingTop,
    col: getComputedStyle(document.getElementById("fake-chat")).color,
  }));
  await page.locator('[data-theme-look="Nebula Custom"][data-look-key="background-blur"]').fill("18");
  await page.locator('[data-theme-look="Nebula Custom"][data-look-key="brand-accent"]').fill("#ee4488");
  await page.waitForTimeout(60);
  const fbAfter = await page.evaluate(() => ({
    blur: getComputedStyle(document.documentElement).getPropertyValue("--background-blur").trim(),
    accent: getComputedStyle(document.documentElement).getPropertyValue("--brand-accent").trim(),
    pad: getComputedStyle(document.getElementById("fake-chat")).paddingTop,
    col: getComputedStyle(document.getElementById("fake-chat")).color,
  }));
  check("fallback theme: changing controls updates computed CSS variables and visible element properties",
    fbBefore.blur === "6px" && fbAfter.blur === "18px" && fbAfter.pad === "18px" &&
    fbBefore.accent === "#44aaee" && fbAfter.accent === "#ee4488" && fbAfter.col !== fbBefore.col,
    JSON.stringify({fbBefore, fbAfter}));
  // Switch to the empty theme -> one-line note, previous fallback variables removed.
  await page.locator('.dc-theme[data-theme="Minimal Empty"]').click();
  await page.locator('.dc-theme[data-theme="Nebula Custom"]').click();
  await page.waitForTimeout(80);
  const emptyCheck = await page.evaluate(() => ({
    note: (document.querySelector(".dc-look-note") || {}).textContent || "",
    style: !!document.getElementById("dc-look-style"),
  }));
  check("fallback theme with no usable variables: shows one-line note and removes previous theme's variables",
    /No adjustable settings/.test(emptyCheck.note) && !emptyCheck.style && errors.length === 0, JSON.stringify({emptyCheck, errors}));
  await context.close();
}

async function dockTests(browser) {
  // 1. old state without mode -> floating with unchanged rect
  const oldState = {x: 160, y: 100, right: null, w: 300, h: 360, collapsed: false};
  let {context, page, errors} = await open(browser, {stores: {ControlsPanel: oldState}});
  const rect0 = await page.locator(".dc-root").boundingBox();
  check("dock: old state -> floating with unchanged rect", Math.abs(rect0.x - 160) <= 1 && Math.abs(rect0.y - 100) <= 1 && Math.abs(rect0.width - 300) <= 1 && Math.abs(rect0.height - 360) <= 1 && !(await page.locator("#dk-dock-col").count()), JSON.stringify(rect0));

  // 2. mode button -> root inside column, mode saved, #dk-dock-css present
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(80);
  const att = await page.evaluate(() => {
    const col = document.getElementById("dk-dock-col"), root = document.querySelector(".dc-root"), grip = document.querySelector(".dc-grip");
    const btn = document.querySelector('[data-act="mode"]');
    return {inCol: !!(col && col.contains(root)), css: !!document.getElementById("dk-dock-css"), mode: window.__store.ControlsPanel.state.mode,
      cls: root.classList.contains("dc-attached"), pressed: btn.getAttribute("aria-pressed"), title: btn.title,
      gripHidden: getComputedStyle(grip).display === "none"};
  });
  check("dock: mode button attaches root inside column, saves mode, adds #dk-dock-css", att.inCol && att.css && att.mode === "attached" && att.cls && att.pressed === "true" && att.title === "Float" && att.gripHidden, JSON.stringify(att));
  const attachedBox = await page.locator(".dc-root").boundingBox();
  await page.locator(".dc-header").focus();
  await page.keyboard.press("ArrowLeft");
  const afterArrow = await page.locator(".dc-root").boundingBox();
  check("dock: header arrow keys no-op while attached", near(attachedBox, afterArrow, 0.5), JSON.stringify({attachedBox, afterArrow}));

  // 3. collapse -> circle, column and style gone; expand -> back
  await page.locator(".dc-toggle").click();
  await settle(page);
  const colGone = await page.evaluate(() => ({col: !!document.getElementById("dk-dock-col"), css: !!document.getElementById("dk-dock-css"), collapsed: document.querySelector(".dc-root").classList.contains("dc-collapsed")}));
  const orbBox = await page.locator(".dc-orb").boundingBox();
  check("dock: collapse -> circle, column and style gone", !colGone.col && !colGone.css && colGone.collapsed && near(orbBox, {x: 296, y: 42}, 1), JSON.stringify({colGone, orbBox}));
  await page.locator(".dc-orb").click();
  await settle(page);
  const backIn = await page.evaluate(() => ({inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".dc-root"))), css: !!document.getElementById("dk-dock-css")}));
  check("dock: expand returns panel to column", backIn.inCol && backIn.css, JSON.stringify(backIn));

  // 4. float again -> previous x/y/w/h
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(80);
  const floatBack = await page.locator(".dc-root").boundingBox();
  const floatInfo = await page.evaluate(() => ({col: !!document.getElementById("dk-dock-col"), css: !!document.getElementById("dk-dock-css"), mode: window.__store.ControlsPanel.state.mode}));
  check("dock: float again restores previous x/y/w/h and removes column", !floatInfo.col && !floatInfo.css && floatInfo.mode === "float" && Math.abs(floatBack.x - 160) <= 1 && Math.abs(floatBack.y - 100) <= 1 && Math.abs(floatBack.width - 300) <= 1 && Math.abs(floatBack.height - 360) <= 1, JSON.stringify({floatBack, floatInfo}));

  // 5. quick drop at right edge (< 300 ms) stays floating; hold >= 300 ms shows hint and attaches on drop
  const hbQ = await page.locator(".dc-header").boundingBox();
  await page.mouse.move(hbQ.x + 40, hbQ.y + 10); await page.mouse.down();
  await page.mouse.move(1590, 200, {steps: 4});
  const quickHint = await page.evaluate(() => { const h = document.querySelector(".dk-hint"); return !!(h && getComputedStyle(h).display !== "none"); });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const quickRes = await page.evaluate(() => ({mode: window.__store.ControlsPanel.state.mode, inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".dc-root")))}));
  check("dock: quick drop at right edge (< 300 ms) shows no hint and stays floating", !quickHint && quickRes.mode === "float" && !quickRes.inCol, JSON.stringify({quickHint, quickRes}));

  const hb0 = await page.locator(".dc-header").boundingBox();
  await page.mouse.move(hb0.x + 40, hb0.y + 10); await page.mouse.down();
  await page.mouse.move(1590, 200, {steps: 4});
  await page.waitForTimeout(600);
  const hintOn = await page.evaluate(() => { const h = document.querySelector(".dk-hint"); return !!(h && getComputedStyle(h).display !== "none"); });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const dropAtt = await page.evaluate(() => {
    const h = document.querySelector(".dk-hint");
    return {inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".dc-root"))),
      hintVisible: !!(h && getComputedStyle(h).display !== "none"), mode: window.__store.ControlsPanel.state.mode};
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
  const ahb = await page.locator(".dc-header").boundingBox();
  await page.mouse.move(ahb.x + 40, ahb.y + 10); await page.mouse.down();
  await page.mouse.move(colRect.x - 10, ahb.y + 10, {steps: 4});
  const stillAttached = await page.evaluate(() => window.__addons.ControlsPanel.instance.state.mode === "attached");
  await page.mouse.move(colRect.x - 120, ahb.y + 80, {steps: 6});
  await page.mouse.up();
  await page.waitForTimeout(80);
  const draggedOut = await page.evaluate(() => ({mode: window.__store.ControlsPanel.state.mode, col: !!document.getElementById("dk-dock-col"), inBody: document.querySelector(".dc-root").parentNode === document.body}));
  check("dock: header drag out -> floating past 24 px threshold", stillAttached && draggedOut.mode === "float" && !draggedOut.col && draggedOut.inBody, JSON.stringify({stillAttached, draggedOut}));

  // 8. stop()+start() within 1.5 s -> column never removed; stop() alone -> gone after grace
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(80);
  const reload = await page.evaluate(async () => {
    const colBefore = document.getElementById("dk-dock-col");
    let removed = false;
    const obs = new MutationObserver(() => { if (!colBefore.isConnected) removed = true; });
    obs.observe(colBefore.parentNode, {childList: true});
    window.__addons.ControlsPanel.instance.stop();
    const hasPh = !!document.querySelector(".dk-ph");
    await new Promise(r => setTimeout(r, 120));
    window.__addons.ControlsPanel.instance.start();
    await new Promise(r => setTimeout(r, 60));
    obs.disconnect();
    const colAfter = document.getElementById("dk-dock-col");
    return {same: colBefore === colAfter, removed, hasPh, inCol: !!(colAfter && colAfter.contains(document.querySelector(".dc-root")))};
  });
  check("dock: stop()+start() within 1.5 s keeps column (never removed)", reload.same && !reload.removed && reload.hasPh && reload.inCol, JSON.stringify(reload));

  const stopAlone = await page.evaluate(async () => {
    window.__dcDock.hint(true);
    window.__addons.ControlsPanel.instance.stop();
    const h0 = document.querySelector(".dk-hint");
    const hintHiddenOnStop = !(h0 && getComputedStyle(h0).display !== "none");
    const duringGrace = !!document.getElementById("dk-dock-col");
    await new Promise(r => setTimeout(r, 1700));
    return {hintHiddenOnStop, duringGrace, colAfter: !!document.getElementById("dk-dock-col"), cssAfter: !!document.getElementById("dk-dock-css"), hintAfterTeardown: !!document.querySelector(".dk-hint")};
  });
  check("dock: stop() hides hint immediately and teardown removes column, style and hint after grace", stopAlone.hintHiddenOnStop && stopAlone.duringGrace && !stopAlone.colAfter && !stopAlone.cssAfter && !stopAlone.hintAfterTeardown, JSON.stringify(stopAlone));

  const noRegOnStop = await page.evaluate(() => {
    delete window.__dcDock;
    window.__addons.ControlsPanel.instance.state.mode = "float";
    window.__addons.ControlsPanel.instance.start();
    window.__addons.ControlsPanel.instance.stop();
    const created = !!window.__dcDock;
    window.__addons.ControlsPanel.instance.state.mode = "attached";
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
    window.__addons.ControlsPanel.instance.start();
    const reg = window.__dcDock;
    const ok = reg.v === 5 && destroyed && reg.has("dummy") && reg.has("controls") &&
      !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(dummy));
    reg.detach("dummy"); dummy.remove();
    return {ok, v: reg.v, destroyed};
  });
  check("dock: fake v0 window.__dcDock upgraded with entries kept", upgraded.ok, JSON.stringify(upgraded));
  check("dock: no page errors", errors.length === 0, errors.join("; "));
  await context.close();
}

async function demoPerThemeLook(browser) {
  const dir = path.join(SHOTS, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const viewport = {width: 1280, height: 820};
  const {context, page} = await open(browser, {
    themes: THEMES(),
    stores: {ControlsPanel: {collapsed: false, x: 880, y: 30, right: null, h: 760, folds: {sound: true}}},
    viewport, video: true, wait: 600,
  });
  const frames = [];
  const cdp = await context.newCDPSession(page);
  cdp.on("Page.screencastFrame", f => {
    const file = "f" + String(frames.length + 1).padStart(5, "0") + ".jpg";
    fs.writeFileSync(path.join(dir, file), Buffer.from(f.data, "base64"));
    frames.push({file, ts: f.metadata.timestamp});
    cdp.send("Page.screencastFrameAck", {sessionId: f.sessionId}).catch(() => {});
  });
  await cdp.send("Page.startScreencast", {format: "jpeg", quality: 78, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1});
  const cap = t => page.evaluate(t => window.setCaption && window.setCaption(t), t);
  const pause = ms => page.waitForTimeout(ms);
  const click = async sel => { const b = await page.locator(sel).first().boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, {steps: 12}); await pause(160); await page.mouse.down(); await pause(50); await page.mouse.up(); };
  const setColor = async (sel, hex) => { const b = await page.locator(sel).first().boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, {steps: 10}); await page.locator(sel).evaluate((i, v) => { i.value = v; i.dispatchEvent(new Event("input", {bubbles: true})); i.dispatchEvent(new Event("change", {bubbles: true})); }, hex); };
  const dragSlider = async (sel, stop) => {
    const b = await page.locator(sel).first().boundingBox(), y = b.y + b.height / 2;
    const v = await page.locator(sel).first().evaluate(i => (Number(i.value) - Number(i.min)) / (Number(i.max) - Number(i.min)));
    await page.mouse.move(b.x + 7 + v * (b.width - 14), y, {steps: 10}); await page.mouse.down();
    await page.mouse.move(b.x + 7 + stop * (b.width - 14), y, {steps: 14}); await pause(350); await page.mouse.up();
  };

  await page.mouse.move(500, 400);
  await cap("Frosted Glass active: curated Look controls"); await pause(1200);
  await cap("Adjust Frosted Glass accent, blur and darkness live");
  await setColor('[data-theme-look="Frosted Glass"][data-look-key="gradient-primary"]', "#e04070"); await pause(600);
  await dragSlider('[data-theme-look="Frosted Glass"][data-look-key="bg-blur"]', 0.75);
  await dragSlider('[data-theme-look="Frosted Glass"][data-look-key="middle-brightness"]', 0.3); await pause(700);
  await cap("Switch to a custom theme: Look auto-detects its CSS variables");
  await click('.dc-theme[data-theme="Nebula Custom"]'); await pause(200);
  await click('.dc-theme[data-theme="Frosted Glass"]'); await pause(900);
  await setColor('[data-theme-look="Nebula Custom"][data-look-key="brand-accent"]', "#33ccaa"); await pause(500);
  await dragSlider('[data-theme-look="Nebula Custom"][data-look-key="background-blur"]', 0.75); await pause(700);
  await cap("Two themes on: each theme gets its own subheading and Reset");
  await click('.dc-theme[data-theme="Frosted Glass"]'); await pause(1200);
  await cap("Switch back to Frosted Glass via BetterDiscord settings: Look follows");
  await page.evaluate(() => { window.externalTheme("Nebula Custom", false); window.externalTheme("Frosted Glass", true); });
  await pause(1500);
  await page.mouse.move(520, 420, {steps: 8}); await pause(400);
  await cap(""); await pause(250);
  await cdp.send("Page.stopScreencast");
  await context.close();
  if (frames.length < 2) throw new Error("no screencast frames");
  const lines = [];
  frames.forEach((f, i) => { lines.push("file '" + f.file + "'", "duration " + Math.max(0.01, (frames[i + 1] || {ts: f.ts + 0.3}).ts - f.ts).toFixed(3)); });
  lines.push("file '" + frames[frames.length - 1].file + "'");
  fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
  const out = path.join(SHOTS, PREFIX + "per-theme-demo.mp4");
  execFileSync(process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out], {cwd: dir, stdio: "inherit"});
  fs.rmSync(dir, {recursive: true, force: true});
  results.push(["PASS", "per-theme video saved (" + Math.round(fs.statSync(out).size / 1024) + " KB)", out]);
}

const TSHOTS = process.env.THEME_SHOTS || SHOTS;
async function clipOf(page) {
  await page.mouse.move(5, 890);
  await page.waitForTimeout(250);
  const b = await page.locator(".dc-root").boundingBox();
  return {x: b.x - 16, y: b.y - 16, width: b.width + 32, height: b.height + 32};
}

async function demoThemes(browser) {
  const dir = path.join(TSHOTS, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const viewport = {width: 1280, height: 820};
  const {context, page} = await open(browser, {themes: THEMES(), stores: {ControlsPanel: {collapsed: false, x: 760, y: 50, right: null, h: 740}, UsagePanel: C, HealthPanel: C}, viewport, video: true, wait: 600});
  const frames = [];
  const cdp = await context.newCDPSession(page);
  cdp.on("Page.screencastFrame", f => {
    const file = "f" + String(frames.length + 1).padStart(5, "0") + ".jpg";
    fs.writeFileSync(path.join(dir, file), Buffer.from(f.data, "base64"));
    frames.push({file, ts: f.metadata.timestamp});
    cdp.send("Page.screencastFrameAck", {sessionId: f.sessionId}).catch(() => {});
  });
  await cdp.send("Page.startScreencast", {format: "jpeg", quality: 75, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1});
  const cap = t => page.evaluate(t => window.setCaption && window.setCaption(t), t);
  const pause = ms => page.waitForTimeout(ms);
  const click = async sel => { const b = await page.locator(sel).first().boundingBox(); await page.mouse.move(b.x + b.width - 20, b.y + b.height / 2, {steps: 14}); await pause(200); await page.mouse.down(); await pause(60); await page.mouse.up(); };
  await page.mouse.move(400, 400);
  await cap("Themes: every installed BetterDiscord theme, a switch each"); await pause(1600);
  await cap("Turn Frosted Glass off: Look shows a note when no theme is on"); await click('.dc-theme[data-theme="Frosted Glass"]'); await pause(1900);
  await cap("Turn a custom theme on"); await click('.dc-theme[data-theme="Nebula Custom"]'); await pause(1500);
  await cap("Switched in BetterDiscord's own settings: the panel follows"); await page.evaluate(() => { window.externalTheme("Nebula Custom", false); window.externalTheme("Frosted Glass", true); }); await pause(1600);
  await page.mouse.move(420, 600, {steps: 10}); await pause(700); // repaint so the last frames show the settled switches
  await cap(""); await pause(300);
  await cdp.send("Page.stopScreencast");
  await context.close();
  const lines = [];
  frames.forEach((f, i) => { lines.push("file '" + f.file + "'", "duration " + Math.max(0.01, (frames[i + 1] || {ts: f.ts + 0.3}).ts - f.ts).toFixed(3)); });
  lines.push("file '" + frames[frames.length - 1].file + "'");
  fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
  const out = path.join(TSHOTS, "themes-demo.mp4");
  execFileSync(process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out], {cwd: dir, stdio: "inherit"});
  fs.rmSync(dir, {recursive: true, force: true});
  results.push(["PASS", "themes video saved (" + Math.round(fs.statSync(out).size / 1024) + " KB)", out]);
}

async function demo(browser) {
  const dir = path.join(SHOTS, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const viewport = {width: 760, height: 420};
  const ffmpeg = process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg";
  const base = {video: true, viewport, boot: [["ControlsPanel", "cp"], ["HealthPanel", "hp"], ["UsagePanel", "up"]],
    stores: {ControlsPanel: {collapsed: true, right: 60, y: 110}, UsagePanel: C, HealthPanel: C}, wait: 1300};
  let context, page, recorded = true;
  try { ({context, page} = await open(browser, Object.assign({recordVideo: dir}, base))); }
  catch (error) { // Playwright's ffmpeg build is missing: screencast frames instead
    recorded = false;
    ({context, page} = await open(browser, base));
  }
  const frames = [];
  let cdp = null;
  if (!recorded) {
    cdp = await context.newCDPSession(page);
    cdp.on("Page.screencastFrame", f => {
      const file = "f" + String(frames.length + 1).padStart(5, "0") + ".jpg";
      fs.writeFileSync(path.join(dir, file), Buffer.from(f.data, "base64"));
      frames.push({file, ts: f.metadata.timestamp});
      cdp.send("Page.screencastFrameAck", {sessionId: f.sessionId}).catch(() => {});
    });
    await cdp.send("Page.startScreencast", {format: "jpeg", quality: 85, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1});
  }
  const cap = s => page.evaluate(s => window.setCaption(s), s);
  const pause = ms => page.waitForTimeout(ms);
  const to = async (sel, steps = 12) => { const b = await page.locator(sel).boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, {steps}); return b; };
  const press = async (button = "left") => { await page.mouse.down({button}); await pause(70); await page.mouse.up({button}); };
  await page.mouse.move(560, 300);
  await cap("Controls, Health, Usage docked in the server header"); await pause(1600);
  await cap("Hover: sound state and volume at a glance"); await to(".dc-orb"); await pause(1300);
  await cap("Click: the Controls panel opens"); await press(); await pause(1300);
  await cap("Mute all Discord audio"); await to(".dc-mute"); await pause(300); await press(); await pause(1300);
  await cap("Unmute"); await press(); await pause(900);
  await cap("Volume slider: 100 % = Discord's normal level");
  const sb = await page.locator(".dc-volume .dc-slider").boundingBox();
  await page.mouse.move(sb.x + sb.width * 0.8, sb.y + sb.height / 2, {steps: 10}); await page.mouse.down();
  await page.mouse.move(sb.x + sb.width * 0.35, sb.y + sb.height / 2, {steps: 18}); await page.mouse.move(sb.x + sb.width * 0.6, sb.y + sb.height / 2, {steps: 12}); await page.mouse.up(); await pause(1000);
  await cap("Collapse: back to the dock"); await to(".dc-toggle"); await pause(200); await press(); await pause(900);
  await cap("Right-click the circle: quick mute"); await to(".dc-orb"); await pause(300); await press("right"); await pause(1700);
  await cap(""); await pause(300);
  let out;
  if (recorded) {
    const vid = page.video();
    await context.close();
    out = path.join(SHOTS, PREFIX + "controls-demo.webm");
    fs.copyFileSync(await vid.path(), out);
  } else {
    await cdp.send("Page.stopScreencast");
    await context.close();
    if (frames.length < 2) throw new Error("no screencast frames");
    const lines = [];
    frames.forEach((f, i) => { lines.push("file '" + f.file + "'", "duration " + Math.max(0.01, (frames[i + 1] || {ts: f.ts + 0.3}).ts - f.ts).toFixed(3)); });
    lines.push("file '" + frames[frames.length - 1].file + "'");
    fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");
    out = path.join(SHOTS, PREFIX + "controls-demo.mp4");
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
      "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out], {cwd: dir, stdio: "inherit"});
  }
  fs.rmSync(dir, {recursive: true, force: true});
  results.push(["PASS", "video saved (" + (recorded ? "recordVideo" : "screencast + ffmpeg") + ", " + Math.round(fs.statSync(out).size / 1024) + " KB)", out]);
}

main().catch(e => { console.error(e); process.exitCode = 1; });
