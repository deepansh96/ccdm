// Combined headless test harness for the shared right-side dock column across all four plugins.
// Usage:
//   PW=<playwright-core> CHROME=<headless shell> SHOT_DIR=<dir> SHOT_PREFIX=<p> node harness/dock/run.js
const path = require("path"), fs = require("fs");
const {chromium} = require(process.env.PW || "playwright-core");

const REPO = path.resolve(__dirname, "..", "..");
const SHOTS = process.env.SHOT_DIR || path.join(REPO, "shots");
const PREFIX = process.env.SHOT_PREFIX || "dock-";
const PAGE = "file://" + path.join(__dirname, "dock.html");

const PLUGIN_FILES = {
  usage: path.join(REPO, "UsagePanel.plugin.js"),
  health: path.join(REPO, "health", "HealthPanel.plugin.js"),
  controls: path.join(REPO, "controls", "ControlsPanel.plugin.js"),
  agents: path.join(REPO, "agents", "AgentsPanel.plugin.js"),
};
const SRCS = {};
for (const [k, p] of Object.entries(PLUGIN_FILES)) SRCS[k] = fs.readFileSync(p, "utf8");

const usageRaw = fs.readFileSync(path.join(REPO, "usage.sample.json"), "utf8");
const NOW = Date.parse(JSON.parse(usageRaw).generated_at) + 7 * 60000;
const healthObj = JSON.parse(fs.readFileSync(path.join(REPO, "health", "harness", "data", "healthy.json"), "utf8"));
healthObj.generated_at = new Date(NOW - 4000).toISOString();
const agentsObj = JSON.parse(fs.readFileSync(path.join(REPO, "agents", "harness", "state.json"), "utf8"));
agentsObj.generated_at = new Date(NOW - 8000).toISOString();

const FILES = {
  "/BD/usage-panel/usage.json": usageRaw,
  "/BD/usage-panel/health.json": JSON.stringify(healthObj),
  "/BD/agents-panel/state.json": JSON.stringify(agentsObj),
};

const ALL_PLUGINS = [
  ["UsagePanel", "usage", ".up-root", 10],
  ["HealthPanel", "health", ".hp-root", 20],
  ["ControlsPanel", "controls", ".dc-root", 30],
  ["AgentsPanel", "agents", ".ap-root", 40],
];
const CLS_TO_ID = {"up-root": "usage", "hp-root": "health", "dc-root": "controls", "ap-root": "agents"};
const ID_ORDER = {usage: 10, health: 20, controls: 30, agents: 40};

const results = [];
const check = (name, ok, extra) => {
  results.push([ok ? "PASS" : "FAIL", name, ok ? "" : String(extra === undefined ? "" : extra).slice(0, 600)]);
};

function staticChecks() {
  const blocks = {};
  for (const [k, src] of Object.entries(SRCS)) {
    const m = src.match(/\/\* dk-dock v5 \*\/[\s\S]*?\/\* end dk-dock \*\//);
    blocks[k] = m ? m[0] : null;
  }
  const allFound = Object.values(blocks).every(Boolean);
  const ref = blocks.usage;
  const identical = allFound && Object.values(blocks).every(b => b === ref);
  const hasComment = !!(ref && /Bump DK_V on every change to this block: a running registry of the same version is never replaced\./.test(ref) && /\bconst DK_V = 5;/.test(ref));
  check("static: dk-dock v5 block present, DK_V=5 with version comment, and byte-identical in all 4 plugins", identical && hasComment,
    allFound ? Object.entries(blocks).filter(([, b]) => b !== ref).map(([k]) => k).join(",") : "missing v5 block");
}

function attachedStore(names, dockState) {
  const st = {};
  for (const n of names) {
    st[n] = {state: {collapsed: false, mode: "attached", x: 120, y: 100, right: null, w: 330, h: 360}};
  }
  if (dockState) st.DcDock = {state: dockState};
  return st;
}

async function open(browser, opts = {}) {
  const viewport = opts.viewport || {width: 1400, height: 900};
  const context = await browser.newContext({viewport, deviceScaleFactor: 1, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce"});
  await context.addInitScript(dk => { window.__DK = dk; }, {
    files: FILES,
    now: NOW,
    srcs: SRCS,
    boot: opts.boot || ALL_PLUGINS.map(([n, k]) => [n, k]),
    store: opts.store || attachedStore(ALL_PLUGINS.map(([n]) => n)),
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(PAGE);
  await page.waitForTimeout(220);
  return {context, page, errors};
}

async function inspectLayout(page) {
  return page.evaluate(() => {
    const W = window.innerWidth, H = window.innerHeight;
    const col = document.getElementById("dk-dock-col");
    const list = col ? col.querySelector(".dk-list") : null;
    const bar = document.getElementById("discord-bar");
    const content = document.getElementById("discord-content");
    const colR = col ? col.getBoundingClientRect() : null;
    const barR = bar ? bar.getBoundingClientRect() : null;
    const contentR = content ? content.getBoundingClientRect() : null;
    const items = col ? [...col.querySelectorAll(".dk-item")].map(n => {
      const r = n.getBoundingClientRect();
      return {
        cls: n.className.split(" ")[0],
        isOpen: n.classList.contains("dk-open"),
        isTab: n.classList.contains("dk-tab"),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        left: Math.round(r.left),
        right: Math.round(r.right),
        h: Math.round(r.height),
        w: Math.round(r.width),
      };
    }) : [];
    let overlap = false;
    for (let i = 1; i < items.length; i++) {
      if (items[i].top < items[i - 1].bottom - 1) overlap = true;
    }
    return {
      W, H,
      hasCol: !!col,
      hasCss: !!document.getElementById("dk-dock-css"),
      inBaseLayer: !!(col && document.getElementById("base-layer").contains(col)),
      overlay: !!(col && col.classList.contains("dk-overlay")),
      openId: window.__dcDock ? window.__dcDock.openId() : null,
      listScrollH: list ? Math.round(list.scrollHeight) : 0,
      listClientH: list ? Math.round(list.clientHeight) : 0,
      listScrolls: !!(list && list.scrollHeight > list.clientHeight + 1),
      col: colR ? {left: Math.round(colR.left), right: Math.round(colR.right), top: Math.round(colR.top), bottom: Math.round(colR.bottom), width: Math.round(colR.width), height: Math.round(colR.height)} : null,
      barW: barR ? Math.round(barR.width) : 0,
      contentRight: contentR ? Math.round(contentR.right) : 0,
      items,
      overlap,
    };
  });
}

function accordionProblems(info, wantIds, wantOpenId, allowColScroll = false) {
  const errs = [];
  if (!info.hasCol || !info.hasCss || !info.inBaseLayer) errs.push("missing col/css/baseLayer");
  if (info.overlap) errs.push("overlap");
  if (!allowColScroll && info.listScrolls) errs.push(`list scrolls (${info.listScrollH}>${info.listClientH})`);
  if (info.col && info.col.bottom > info.H) errs.push(`col.bottom ${info.col.bottom} > H ${info.H}`);
  if (info.items.length !== wantIds.length) errs.push(`item count ${info.items.length} !== ${wantIds.length}`);
  if (info.openId !== wantOpenId) errs.push(`openId ${info.openId} !== ${wantOpenId}`);
  const opens = info.items.filter(i => i.isOpen);
  if (opens.length !== 1) errs.push(`open count ${opens.length}`);
  if (info.items.length) {
    const first = info.items[0];
    if (!first.isOpen || first.isTab) errs.push("first item not dk-open");
    if (CLS_TO_ID[first.cls] !== wantOpenId) errs.push(`first item ${first.cls} !== ${wantOpenId}`);
    const tabs = info.items.slice(1);
    const wantTabIds = wantIds.filter(id => id !== wantOpenId).sort((a, b) => ID_ORDER[a] - ID_ORDER[b]);
    const gotTabIds = tabs.map(t => CLS_TO_ID[t.cls]);
    if (gotTabIds.join(",") !== wantTabIds.join(",")) errs.push(`tabs order ${gotTabIds.join(",")} !== ${wantTabIds.join(",")}`);
    if (tabs.some(t => !t.isTab || t.isOpen)) errs.push("tab missing dk-tab or has dk-open");
    if (tabs.length) {
      if (Math.abs((tabs[0].top - first.bottom) - 4) > 1) errs.push(`gap open->tab ${tabs[0].top - first.bottom}`);
      for (let i = 1; i < tabs.length; i++) {
        if (Math.abs((tabs[i].top - tabs[i - 1].bottom) - 4) > 1) errs.push(`gap tab ${i - 1}->${i} is ${tabs[i].top - tabs[i - 1].bottom}`);
      }
      const hs = tabs.map(t => t.h);
      if (Math.max(...hs) - Math.min(...hs) > 1) errs.push(`tab heights differ: ${hs.join(",")}`);
      if (tabs.some(t => t.h > 48 || t.h < 28)) errs.push(`tab height out of range: ${hs.join(",")}`);
      if (info.col && Math.abs(tabs[tabs.length - 1].bottom - info.col.bottom) > 2) errs.push(`tabs not at col bottom: ${tabs[tabs.length - 1].bottom} vs ${info.col.bottom}`);
    } else if (info.col && Math.abs(first.bottom - info.col.bottom) > 2) {
      errs.push(`single open does not fill col: ${first.bottom} vs ${info.col.bottom}`);
    }
  }
  return errs;
}

async function tests(browser) {
  fs.mkdirSync(SHOTS, {recursive: true});

  // 1. All four attached at 1400x900 with Agents open + 3 tabs at bottom
  let {context, page, errors} = await open(browser, {
    viewport: {width: 1400, height: 900},
    store: attachedStore(ALL_PLUGINS.map(([n]) => n), {width: 340, open: "agents"}),
  });
  const all4 = await inspectLayout(page);
  const p4 = accordionProblems(all4, ["usage", "health", "controls", "agents"], "agents");
  check("all 4 attached (Agents open): 1 dk-open first, 3 equal-height <=48px tabs at bottom in order, 4px gap, no column scroll",
    p4.length === 0, p4.join("; ") + " " + JSON.stringify(all4.items));
  check("all 4 attached: content_ right <= column left + 1, title bar full 1400px, no page errors",
    !all4.overlay && all4.contentRight <= all4.col.left + 1 && all4.barW === 1400 && errors.length === 0,
    JSON.stringify({all4, errors}));
  await page.screenshot({path: path.join(SHOTS, PREFIX + "all-four.png")});

  // 2. Click a tab (Controls) -> roles swap, body visible, former open (Agents) becomes a tab, dk-dock-change fires, state saved
  await page.evaluate(() => {
    window.__dkChanges = 0;
    window.addEventListener("dk-dock-change", () => { window.__dkChanges++; });
  });
  await page.locator(".dc-root .dc-header").click();
  await page.waitForTimeout(100);
  const afterClick = await inspectLayout(page);
  const clickMeta = await page.evaluate(() => {
    const body = document.querySelector(".dc-root .dc-body");
    const br = body ? body.getBoundingClientRect() : null;
    const apBody = document.querySelector(".ap-root .ap-body");
    return {
      dcBodyH: br ? Math.round(br.height) : 0,
      apBodyVisible: apBody ? getComputedStyle(apBody).display !== "none" : false,
      savedOpen: window.__store.DcDock && window.__store.DcDock.state && window.__store.DcDock.state.open,
      changes: window.__dkChanges,
    };
  });
  const pClick = accordionProblems(afterClick, ["usage", "health", "controls", "agents"], "controls");
  check("click Controls tab -> Controls dk-open at top with body visible, Agents becomes dk-tab, dk-dock-change fires & state saved",
    pClick.length === 0 && clickMeta.dcBodyH > 100 && !clickMeta.apBodyVisible && clickMeta.savedOpen === "controls" && clickMeta.changes >= 1,
    pClick.join("; ") + " " + JSON.stringify(clickMeta));
  await page.screenshot({path: path.join(SHOTS, PREFIX + "controls-open.png")});

  // 3. Keyboard: Enter & Space on focused tab headers open those tabs
  await page.locator(".hp-root .hp-header").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(80);
  const afterEnter = await inspectLayout(page);
  await page.locator(".up-root .up-header").focus();
  await page.keyboard.press("Space");
  await page.waitForTimeout(80);
  const afterSpace = await inspectLayout(page);
  check("keyboard Enter & Space on focused tab headers open Health then Usage",
    afterEnter.openId === "health" && accordionProblems(afterEnter, ["usage", "health", "controls", "agents"], "health").length === 0 &&
    afterSpace.openId === "usage" && accordionProblems(afterSpace, ["usage", "health", "controls", "agents"], "usage").length === 0,
    JSON.stringify({afterEnter: afterEnter.openId, afterSpace: afterSpace.openId}));

  // 4. Header buttons on a tab do NOT open it (mode floats it, collapse collapses it), 3 attached accordion verified
  // Usage is currently open; Health, Controls, Agents are tabs.
  await page.locator('.hp-root [data-act="mode"]').click();
  await page.waitForTimeout(100);
  const afterTabFloat = await inspectLayout(page);
  const hpFloated = await page.evaluate(() => document.querySelector(".hp-root").parentNode === document.body && window.__addons.HealthPanel.instance.state.mode === "float");
  const p3a = accordionProblems(afterTabFloat, ["usage", "controls", "agents"], "usage");
  check("mode button on a tab floats it without changing open panel (3 attached accordion valid)",
    hpFloated && p3a.length === 0, p3a.join("; ") + " " + JSON.stringify(afterTabFloat.items));

  // Re-attach Health -> newly attached becomes open
  await page.locator('.hp-root [data-act="mode"]').click();
  await page.waitForTimeout(100);
  const afterReattach = await inspectLayout(page);
  // Click collapse on Controls tab -> Controls collapses to circle, Health stays open
  await page.locator('.dc-root [data-act="collapse"]').click();
  await page.waitForTimeout(100);
  const afterTabCollapse = await inspectLayout(page);
  const dcCollapsed = await page.evaluate(() => window.__addons.ControlsPanel.instance.state.collapsed === true && document.querySelector(".dc-root").parentNode === document.body);
  const p3b = accordionProblems(afterTabCollapse, ["usage", "health", "agents"], "health");
  check("re-attaching a floating panel opens it; collapse button on a tab collapses it without changing open panel",
    afterReattach.openId === "health" && dcCollapsed && p3b.length === 0,
    p3b.join("; ") + " " + JSON.stringify({reattach: afterReattach.openId, dcCollapsed, items: afterTabCollapse.items}));

  // Re-expand Controls from its orb -> attaches back and opens
  await page.locator(".dc-orb").click();
  await page.waitForTimeout(100);

  // 5. Window widths: 1400 / 900 / 700 (with Agents open for clean overlay screenshot)
  await page.locator(".ap-root .ap-header").click();
  await page.waitForTimeout(80);
  await page.setViewportSize({width: 900, height: 800});
  await page.waitForTimeout(160);
  const w900 = await inspectLayout(page);
  check("900px wide: dk-overlay active, reserves nothing (content full 900px), bar 900px, saved mode unchanged",
    w900.overlay && w900.contentRight === 900 && w900.barW === 900 && w900.col.bottom <= 800 &&
    await page.evaluate(() => ["UsagePanel", "HealthPanel", "ControlsPanel", "AgentsPanel"].every(n => window.__addons[n].instance.state.mode === "attached")),
    JSON.stringify(w900));

  await page.setViewportSize({width: 700, height: 800});
  await page.waitForTimeout(160);
  const w700 = await inspectLayout(page);
  check("700px wide: dk-overlay active, column clamped to 45% (315px), reserves nothing, bar 700px",
    w700.overlay && w700.contentRight === 700 && w700.barW === 700 && w700.col.width <= 315 && w700.col.width >= 280 && w700.col.bottom <= 800,
    JSON.stringify(w700));
  await page.screenshot({path: path.join(SHOTS, PREFIX + "overlay-700.png")});

  await page.setViewportSize({width: 1400, height: 900});
  await page.waitForTimeout(160);
  const back1400 = await inspectLayout(page);
  check("widening back to 1400px: overlay clears and content_ shrinks again",
    !back1400.overlay && back1400.contentRight <= back1400.col.left + 1, JSON.stringify(back1400));

  // 6. Drag a tab (Usage) out to floating -> floats, open panel (Agents) unchanged
  const colR = await page.locator("#dk-dock-col").boundingBox();
  const uhb = await page.locator(".up-header").boundingBox();
  await page.mouse.move(uhb.x + 40, uhb.y + 10);
  await page.mouse.down();
  await page.mouse.move(colR.x - 360, 140, {steps: 10});
  await page.mouse.up();
  await page.waitForTimeout(120);
  const afterDrag = await inspectLayout(page);
  const upFloating = await page.evaluate(() => document.querySelector(".up-root").parentNode === document.body && window.__addons.UsagePanel.instance.state.mode === "float");
  const pDrag = accordionProblems(afterDrag, ["health", "controls", "agents"], "agents");
  check("drag Usage tab out -> floats while Agents remains open and Health/Controls stay tabs",
    upFloating && pDrag.length === 0 && afterDrag.contentRight <= afterDrag.col.left + 1,
    pDrag.join("; ") + " " + JSON.stringify(afterDrag.items));
  await page.screenshot({path: path.join(SHOTS, PREFIX + "one-dragged-out.png")});

  // 7. Open panel floated -> next remaining by order (Health) opens
  await page.locator('.ap-root [data-act="mode"]').click();
  await page.waitForTimeout(100);
  const afterOpenFloat = await inspectLayout(page);
  const pNext = accordionProblems(afterOpenFloat, ["health", "controls"], "health");
  check("open panel (Agents) floated -> next remaining by order (Health) becomes dk-open",
    pNext.length === 0, pNext.join("; ") + " " + JSON.stringify(afterOpenFloat.items));

  // 8. Hot-reload of the open panel keeps it open; hot-reload of a tab keeps it a tab
  await page.locator('.up-root [data-act="mode"]').click();
  await page.locator('.ap-root [data-act="mode"]').click();
  await page.waitForTimeout(100);
  await page.locator(".dc-root .dc-header").click();
  await page.waitForTimeout(80);
  const hr = await page.evaluate(async () => {
    const colBefore = document.getElementById("dk-dock-col");
    window.stopPlugin("ControlsPanel");
    await new Promise(r => setTimeout(r, 120));
    const phOpen = !!document.querySelector('.dk-ph.dk-open[data-dk-ph="controls"]');
    window.startPlugin("ControlsPanel", "controls");
    await new Promise(r => setTimeout(r, 120));
    const openAfterOpenReload = window.__dcDock.openId();
    const sameCol1 = document.getElementById("dk-dock-col") === colBefore;
    window.stopPlugin("HealthPanel");
    await new Promise(r => setTimeout(r, 120));
    const phTab = !!document.querySelector('.dk-ph.dk-tab[data-dk-ph="health"]');
    window.startPlugin("HealthPanel", "health");
    await new Promise(r => setTimeout(r, 120));
    const openAfterTabReload = window.__dcDock.openId();
    const sameCol2 = document.getElementById("dk-dock-col") === colBefore;
    return {phOpen, openAfterOpenReload, sameCol1, phTab, openAfterTabReload, sameCol2};
  });
  const afterHr = await inspectLayout(page);
  const pHr = accordionProblems(afterHr, ["usage", "health", "controls", "agents"], "controls");
  check("hot-reload of open panel (Controls) keeps it open; hot-reload of tab (Health) keeps it a tab",
    hr.phOpen && hr.openAfterOpenReload === "controls" && hr.sameCol1 &&
    hr.phTab && hr.openAfterTabReload === "controls" && hr.sameCol2 && pHr.length === 0,
    JSON.stringify({hr, pHr}));

  // 9. Disabling first-started plugin (UsagePanel) while it is open -> after grace, Health opens & column/handle keep working
  await page.locator(".up-root .up-header").click();
  await page.waitForTimeout(80);
  await page.evaluate(() => window.stopPlugin("UsagePanel"));
  await page.waitForTimeout(1700);
  const afterDisableFirst = await inspectLayout(page);
  const pDis = accordionProblems(afterDisableFirst, ["health", "controls", "agents"], "health");
  const hBox = await page.locator(".dk-handle").boundingBox();
  await page.mouse.move(hBox.x + 2, hBox.y + 60); await page.mouse.down();
  await page.mouse.move(hBox.x - 60, hBox.y + 60, {steps: 6}); await page.mouse.up();
  await page.waitForTimeout(80);
  const resizedAfterDisable = await page.evaluate(() => window.__dcDock.width());
  check("disabling first-started plugin (UsagePanel): next by order (Health) opens, column/CSS/resize handle keep working",
    pDis.length === 0 && afterDisableFirst.contentRight <= afterDisableFirst.col.left + 1 &&
    afterDisableFirst.barW === 1400 && resizedAfterDisable >= 390,
    pDis.join("; ") + " " + JSON.stringify({afterDisableFirst, resizedAfterDisable}));
  await context.close();

  // 10. Open panel's body scrolls internally when content is taller (Agents list, Usage accounts, Controls)
  ({context, page, errors} = await open(browser, {
    viewport: {width: 1400, height: 460},
    store: attachedStore(ALL_PLUGINS.map(([n]) => n), {width: 340, open: "agents"}),
  }));
  async function checkInnerScroll(bodySel) {
    return page.evaluate(sel => {
      const list = document.querySelector("#dk-dock-col .dk-list");
      const b = document.querySelector(sel);
      if (!b) return {ok: false, reason: "missing " + sel};
      b.scrollTop = 0;
      const sh = Math.round(b.scrollHeight), ch = Math.round(b.clientHeight);
      b.scrollTop = 80;
      const st = Math.round(b.scrollTop);
      return {
        ok: sh > ch + 4 && st > 0 && !(list && list.scrollHeight > list.clientHeight + 1),
        sh, ch, st,
        listScrollH: list ? Math.round(list.scrollHeight) : 0,
        listClientH: list ? Math.round(list.clientHeight) : 0,
      };
    }, bodySel);
  }
  const scAgents = await checkInnerScroll(".ap-root .ap-body");
  await page.locator(".up-root .up-header").click();
  await page.waitForTimeout(80);
  await page.locator('.up-root [data-act="view"][data-view="accounts"]').click();
  await page.waitForTimeout(80);
  const scUsage = await checkInnerScroll(".up-root .up-body");
  await page.locator(".dc-root .dc-header").click();
  await page.waitForTimeout(80);
  const scControls = await checkInnerScroll(".dc-root .dc-body");
  await page.locator(".hp-root .hp-header").click();
  await page.waitForTimeout(80);
  const scHealth = await checkInnerScroll(".hp-root .hp-body");
  check("open panel body scrolls internally without column scrolling (Agents list, Usage accounts, Controls, Health)",
    scAgents.ok && scUsage.ok && scControls.ok && scHealth.ok && errors.length === 0,
    JSON.stringify({scAgents, scUsage, scControls, scHealth, errors}));
  await context.close();

  // 11. Saved open id restored regardless of plugin start order
  const startOrders = [
    [["UsagePanel", "usage"], ["HealthPanel", "health"], ["ControlsPanel", "controls"], ["AgentsPanel", "agents"]],
    [["AgentsPanel", "agents"], ["ControlsPanel", "controls"], ["HealthPanel", "health"], ["UsagePanel", "usage"]],
    [["ControlsPanel", "controls"], ["UsagePanel", "usage"], ["HealthPanel", "health"], ["AgentsPanel", "agents"]],
  ];
  const restoreFails = [];
  for (const boot of startOrders) {
    ({context, page, errors} = await open(browser, {
      viewport: {width: 1400, height: 900},
      boot,
      store: attachedStore(ALL_PLUGINS.map(([n]) => n), {width: 340, open: "controls"}),
    }));
    const info = await inspectLayout(page);
    const p = accordionProblems(info, ["usage", "health", "controls", "agents"], "controls");
    if (p.length || errors.length) restoreFails.push({order: boot.map(x => x[1]).join(","), p, errors});
    await context.close();
  }
  check("saved open id ('controls') restored regardless of plugin start order (3 permutations)",
    restoreFails.length === 0, JSON.stringify(restoreFails));

  // 12. Two attached (Usage + Agents, Agents open) + screenshot
  ({context, page, errors} = await open(browser, {
    viewport: {width: 1400, height: 900},
    boot: [["UsagePanel", "usage"], ["AgentsPanel", "agents"]],
    store: attachedStore(["UsagePanel", "AgentsPanel"], {width: 340, open: "agents"}),
  }));
  const two = await inspectLayout(page);
  const pTwo = accordionProblems(two, ["usage", "agents"], "agents");
  check("two attached (Usage + Agents, Agents open): Agents fills top, Usage tab at bottom, no column scroll",
    pTwo.length === 0 && two.contentRight <= two.col.left + 1 && two.barW === 1400 && errors.length === 0,
    pTwo.join("; ") + " " + JSON.stringify({two, errors}));
  await page.screenshot({path: path.join(SHOTS, PREFIX + "two-attached.png")});
  await context.close();

  // 13. All 15 non-empty subsets of enabled plugins + stopping all removes column & CSS
  ({context, page, errors} = await open(browser, {
    viewport: {width: 1400, height: 900},
    boot: [],
    store: attachedStore(ALL_PLUGINS.map(([n]) => n)),
  }));
  const subsetFailures = [];
  for (let mask = 1; mask < 16; mask++) {
    const active = ALL_PLUGINS.filter((_, i) => (mask & (1 << i)) !== 0);
    const label = active.map(([, k]) => k).join("+");
    await page.evaluate(list => {
      for (const name of Object.keys(window.__addons)) window.stopPlugin(name);
      if (window.__dcDock) {
        for (const id of ["usage", "health", "controls", "agents"]) window.__dcDock.detach(id);
      }
      if (window.__store && window.__store.DcDock) delete window.__store.DcDock;
      for (const [name, key] of list) window.startPlugin(name, key);
    }, active.map(([n, k]) => [n, k]));
    await page.waitForTimeout(80);
    const info = await inspectLayout(page);
    const ids = active.map(([, k]) => k);
    const wantOpen = ids[0];
    const p = accordionProblems(info, ids, wantOpen);
    const ok = p.length === 0 && info.contentRight <= info.col.left + 1 && info.barW === 1400;
    if (!ok) subsetFailures.push({label, wantOpen, p, items: info.items});
  }
  await page.evaluate(() => {
    for (const name of Object.keys(window.__addons)) window.stopPlugin(name);
    for (const id of ["usage", "health", "controls", "agents"]) if (window.__dcDock) window.__dcDock.detach(id);
  });
  await page.waitForTimeout(60);
  const emptyInfo = await inspectLayout(page);
  check("all 15 subsets of enabled plugins: accordion layout, order, tab heights, bounds, content shrink, bar unchanged",
    subsetFailures.length === 0 && errors.length === 0, JSON.stringify({subsetFailures, errors}));
  check("stopping all plugins removes column and #dk-dock-css and restores content width",
    !emptyInfo.hasCol && !emptyInfo.hasCss && emptyInfo.contentRight === 1400 && emptyInfo.barW === 1400,
    JSON.stringify(emptyInfo));

  // 14. Self-check fallback: if base_ padding-right fails to shrink content_, falls back to #app-mount width
  const fb = await page.evaluate(async () => {
    const base = document.getElementById("discord-base");
    const content = document.getElementById("discord-content");
    base.style.setProperty("padding-right", "0px", "important");
    window.startPlugin("UsagePanel", "usage");
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const css = (document.getElementById("dk-dock-css") || {}).textContent || "";
    const colR = document.getElementById("dk-dock-col").getBoundingClientRect();
    const contentR = content.getBoundingClientRect();
    base.style.removeProperty("padding-right");
    window.stopPlugin("UsagePanel");
    if (window.__dcDock) window.__dcDock.detach("usage");
    return {hasFallback: /#app-mount\{width:calc\(100% - \(var\(--dk-w\) \+ 8px\)\)!important\}/.test(css), contentRight: Math.round(contentR.right), colLeft: Math.round(colR.left)};
  });
  check("self-check fallback: falls back to #app-mount width when base_ padding does not shrink content_",
    fb.hasFallback && fb.contentRight <= fb.colLeft + 1, JSON.stringify(fb));

  // 15. Column mounted in body when no baseLayer exists -> automatically moves into baseLayer when one appears
  const reparent = await page.evaluate(async () => {
    const appMount = document.getElementById("app-mount");
    const layers = appMount.querySelector(".layers_a1");
    layers.remove();
    window.startPlugin("UsagePanel", "usage");
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const col1 = document.getElementById("dk-dock-col");
    const inBodyBefore = !!(col1 && col1.parentNode === document.body && col1.classList.contains("dk-in-body"));
    appMount.appendChild(layers);
    await new Promise(r => setTimeout(r, 80));
    const col2 = document.getElementById("dk-dock-col");
    const baseLayer = document.getElementById("base-layer");
    const inBaseAfter = !!(col2 && col2 === col1 && col2.parentNode === baseLayer && !col2.classList.contains("dk-in-body"));
    const contentR = document.getElementById("discord-content").getBoundingClientRect();
    const colR = col2.getBoundingClientRect();
    window.stopPlugin("UsagePanel");
    if (window.__dcDock) window.__dcDock.detach("usage");
    return {inBodyBefore, inBaseAfter, contentRight: Math.round(contentR.right), colLeft: Math.round(colR.left)};
  });
  check("mount observer: column in body moves into baseLayer automatically when baseLayer appears (no plugin render)",
    reparent.inBodyBefore && reparent.inBaseAfter && reparent.contentRight <= reparent.colLeft + 1, JSON.stringify(reparent));

  // 16. hint() performance (computes rect once, subsequent calls only toggle visibility with zero layout reads) + teardown removes hint
  const hintPerf = await page.evaluate(() => {
    window.startPlugin("UsagePanel", "usage");
    const bar = document.getElementById("discord-bar");
    let reads = 0;
    const orig = bar.getBoundingClientRect.bind(bar);
    bar.getBoundingClientRect = () => { reads++; return orig(); };
    window.__dcDock.hint(true);
    window.__dcDock.hint(true);
    window.__dcDock.hint(true);
    const vis1 = getComputedStyle(document.querySelector(".dk-hint")).display !== "none";
    window.__dcDock.hint(false);
    const vis2 = getComputedStyle(document.querySelector(".dk-hint")).display !== "none";
    window.__dcDock.hint(true);
    const vis3 = getComputedStyle(document.querySelector(".dk-hint")).display !== "none";
    bar.getBoundingClientRect = orig;
    window.stopPlugin("UsagePanel");
    const visAfterStop = getComputedStyle(document.querySelector(".dk-hint")).display !== "none";
    window.__dcDock.detach("usage");
    const existsAfterTeardown = !!document.querySelector(".dk-hint");
    return {reads, vis1, vis2, vis3, visAfterStop, existsAfterTeardown};
  });
  check("hint() computes rect once (zero layout reads on repeat calls), stop() hides it, teardown() removes it",
    hintPerf.reads === 1 && hintPerf.vis1 && !hintPerf.vis2 && hintPerf.vis3 && !hintPerf.visAfterStop && !hintPerf.existsAfterTeardown,
    JSON.stringify(hintPerf));

  // 17. Regression: dock CSS must not apply padding-right to Discord mention badges (numberBadge__* base__*)
  const badgeRes = await page.evaluate(async () => {
    window.startPlugin("UsagePanel", "usage");
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const badge = document.getElementById("guild-mention-badge");
    const badgePadRight = getComputedStyle(badge).paddingRight;
    const badgeWidth = Math.round(badge.getBoundingClientRect().width);
    const basePadRight = getComputedStyle(document.getElementById("discord-base")).paddingRight;
    const css = (document.getElementById("dk-dock-css") || {}).textContent || "";
    const contentR = document.getElementById("discord-content").getBoundingClientRect();
    const colR = document.getElementById("dk-dock-col")?.getBoundingClientRect();
    window.stopPlugin("UsagePanel");
    if (window.__dcDock) window.__dcDock.detach("usage");
    return {
      badgePadRight,
      badgeWidth,
      basePadRight,
      contentRight: Math.round(contentR.right),
      colLeft: colR ? Math.round(colR.left) : null,
      hasBaseRule: css.includes("padding-right:calc(var(--dk-w) + 8px)"),
      hasFallback: css.includes("#app-mount{width:"),
    };
  });
  check("mention badge (numberBadge__* base__*) is untouched by dock base_ padding-right",
    badgeRes.badgePadRight === "0px" && badgeRes.badgeWidth <= 24 && parseFloat(badgeRes.basePadRight) >= 280 && badgeRes.hasBaseRule && !badgeRes.hasFallback,
    JSON.stringify(badgeRes));
  await context.close();

  // 18. Side-by-side two columns: Agents in "left" beside Usage in "right" at 1600x900
  ({context, page, errors} = await open(browser, {
    viewport: {width: 1600, height: 900},
    boot: [["UsagePanel", "usage"], ["AgentsPanel", "agents"]],
    store: attachedStore(["UsagePanel", "AgentsPanel"], {
      width: 340,
      open: "usage",
      slots: {left: {width: 340, open: "agents"}, right: {width: 340, open: "usage"}},
      panelSlot: {agents: "left", usage: "right"},
    }),
  }));
  const twoCol = await page.evaluate(() => {
    const col = document.getElementById("dk-dock-col");
    const slots = [...col.querySelectorAll(".dk-slot")];
    const ap = document.querySelector(".ap-root"), up = document.querySelector(".up-root");
    const ar = ap.getBoundingClientRect(), ur = up.getBoundingClientRect();
    const cr = col.getBoundingClientRect();
    const contentR = document.getElementById("discord-content").getBoundingClientRect();
    const barR = document.getElementById("discord-bar").getBoundingClientRect();
    const badge = document.getElementById("guild-mention-badge");
    return {
      slotCount: slots.length,
      slotNames: slots.map(s => s.getAttribute("data-dk-slot")),
      apOpen: ap.classList.contains("dk-open") && !ap.classList.contains("dk-tab"),
      upOpen: up.classList.contains("dk-open") && !up.classList.contains("dk-tab"),
      apCanStack: ap.classList.contains("dk-can-stack"),
      upCanStack: up.classList.contains("dk-can-stack"),
      apRight: Math.round(ar.right), upLeft: Math.round(ur.left),
      apW: Math.round(ar.width), upW: Math.round(ur.width),
      colLeft: Math.round(cr.left), colW: Math.round(cr.width),
      contentRight: Math.round(contentR.right), barW: Math.round(barR.width),
      badgePadRight: getComputedStyle(badge).paddingRight,
    };
  });
  check("two columns side-by-side: Agents (left) + Usage (right) both open, non-overlapping, chat shrunk, bar full",
    twoCol.slotCount === 2 && twoCol.slotNames.join(",") === "left,right" &&
    twoCol.apOpen && twoCol.upOpen && twoCol.apCanStack && twoCol.upCanStack &&
    twoCol.apRight <= twoCol.upLeft && twoCol.apW === 340 && twoCol.upW === 340 &&
    twoCol.contentRight <= twoCol.colLeft + 1 && twoCol.barW === 1600 &&
    twoCol.badgePadRight === "0px" && errors.length === 0,
    JSON.stringify({twoCol, errors}));
  await page.screenshot({path: path.join(SHOTS, PREFIX + "side-by-side.png")});

  // 19. Header Stack / Split button toggles between 1 stacked column and 2 side-by-side columns
  await page.locator('.ap-root [data-act="col"]').click();
  await page.waitForTimeout(100);
  const stacked = await page.evaluate(() => ({
    slotCount: document.querySelectorAll("#dk-dock-col .dk-slot").length,
    colW: Math.round(document.getElementById("dk-dock-col").getBoundingClientRect().width),
    apCanSplit: document.querySelector(".ap-root").classList.contains("dk-can-split"),
    upCanSplit: document.querySelector(".up-root").classList.contains("dk-can-split"),
    contentRight: Math.round(document.getElementById("discord-content").getBoundingClientRect().right),
  }));
  await page.locator('.ap-root [data-act="col"]').click();
  await page.waitForTimeout(100);
  const resplit = await page.evaluate(() => ({
    slotCount: document.querySelectorAll("#dk-dock-col .dk-slot").length,
    apOpen: document.querySelector(".ap-root").classList.contains("dk-open"),
    upOpen: document.querySelector(".up-root").classList.contains("dk-open"),
    apSlot: window.__dcDock.slotOf("agents"),
    upSlot: window.__dcDock.slotOf("usage"),
  }));
  check("header stack/split button merges into 1 column and splits back to 2 side-by-side columns",
    stacked.slotCount === 1 && stacked.colW === 340 && stacked.apCanSplit && stacked.upCanSplit && stacked.contentRight > 1200 &&
    resplit.slotCount === 2 && resplit.apOpen && resplit.upOpen && resplit.apSlot === "left" && resplit.upSlot === "right",
    JSON.stringify({stacked, resplit}));

  // 20. Collapsing Agents frees its column; re-expanding restores it beside Usage in its remembered left slot
  await page.locator('.ap-root [data-act="collapse"]').click();
  await page.waitForTimeout(100);
  const afterApCollapse = await page.evaluate(() => ({
    slotCount: document.querySelectorAll("#dk-dock-col .dk-slot").length,
    colW: Math.round(document.getElementById("dk-dock-col").getBoundingClientRect().width),
    upOpen: document.querySelector(".up-root").classList.contains("dk-open"),
    contentRight: Math.round(document.getElementById("discord-content").getBoundingClientRect().right),
  }));
  await page.locator(".ap-root .ap-orb").click();
  await page.waitForTimeout(120);
  const afterApExpand = await page.evaluate(() => ({
    slotCount: document.querySelectorAll("#dk-dock-col .dk-slot").length,
    apOpen: document.querySelector(".ap-root").classList.contains("dk-open"),
    upOpen: document.querySelector(".up-root").classList.contains("dk-open"),
    apSlot: window.__dcDock.slotOf("agents"),
  }));
  check("collapsing Agents removes left column; re-expanding restores Agents beside Usage",
    afterApCollapse.slotCount === 1 && afterApCollapse.colW === 340 && afterApCollapse.upOpen && afterApCollapse.contentRight > 1200 &&
    afterApExpand.slotCount === 2 && afterApExpand.apOpen && afterApExpand.upOpen && afterApExpand.apSlot === "left",
    JSON.stringify({afterApCollapse, afterApExpand}));

  // 21. Narrow window temporarily merges 2 columns into 1 accordion without losing panelSlot; widening restores 2 columns
  await page.setViewportSize({width: 980, height: 900});
  await page.waitForTimeout(160);
  const narrowMerged = await page.evaluate(() => ({
    slotCount: document.querySelectorAll("#dk-dock-col .dk-slot").length,
    openCount: document.querySelectorAll("#dk-dock-col .dk-open").length,
    tabCount: document.querySelectorAll("#dk-dock-col .dk-tab").length,
    apSlot: window.__dcDock.slotOf("agents"),
    upSlot: window.__dcDock.slotOf("usage"),
  }));
  await page.setViewportSize({width: 1600, height: 900});
  await page.waitForTimeout(160);
  const wideRestored = await page.evaluate(() => ({
    slotCount: document.querySelectorAll("#dk-dock-col .dk-slot").length,
    openCount: document.querySelectorAll("#dk-dock-col .dk-open").length,
    tabCount: document.querySelectorAll("#dk-dock-col .dk-tab").length,
  }));
  check("narrow window merges 2 columns into 1 accordion while preserving slots; widening restores both columns",
    narrowMerged.slotCount === 1 && narrowMerged.openCount === 1 && narrowMerged.tabCount === 1 &&
    narrowMerged.apSlot === "left" && narrowMerged.upSlot === "right" &&
    wideRestored.slotCount === 2 && wideRestored.openCount === 2 && wideRestored.tabCount === 0,
    JSON.stringify({narrowMerged, wideRestored}));

  // 22. Independent resize handles for left and right columns
  const hLeft = await page.locator('.dk-slot[data-dk-slot="left"] .dk-handle').boundingBox();
  await page.mouse.move(hLeft.x + 2, hLeft.y + 80);
  await page.mouse.down();
  await page.mouse.move(hLeft.x - 40, hLeft.y + 80, {steps: 5});
  await page.mouse.up();
  await page.waitForTimeout(80);
  const hRight = await page.locator('.dk-slot[data-dk-slot="right"] .dk-handle').boundingBox();
  await page.mouse.move(hRight.x + 2, hRight.y + 80);
  await page.mouse.down();
  await page.mouse.move(hRight.x + 30, hRight.y + 80, {steps: 5});
  await page.mouse.up();
  await page.waitForTimeout(80);
  const resized = await page.evaluate(() => ({
    leftW: Math.round(document.querySelector('.dk-slot[data-dk-slot="left"]').getBoundingClientRect().width),
    rightW: Math.round(document.querySelector('.dk-slot[data-dk-slot="right"]').getBoundingClientRect().width),
    saved: window.__store.DcDock.state.slots,
  }));
  check("each column resizes independently via its own left-edge handle and saves widths",
    Math.abs(resized.leftW - 380) <= 4 && Math.abs(resized.rightW - 310) <= 4 &&
    Math.abs(resized.saved.left.width - 380) <= 4 && Math.abs(resized.saved.right.width - 310) <= 4,
    JSON.stringify(resized));
  await context.close();

  // 23. Dragging a floating panel to the left edge of an existing dock shows left drop hint and docks beside it
  ({context, page, errors} = await open(browser, {
    viewport: {width: 1600, height: 900},
    boot: [["UsagePanel", "usage"], ["HealthPanel", "health"]],
    store: {
      UsagePanel: {state: {collapsed: false, mode: "attached", x: 120, y: 100, right: null, w: 330, h: 360}},
      HealthPanel: {state: {collapsed: false, mode: "float", x: 120, y: 120, right: null, w: 320, h: 380}},
      DcDock: {state: {width: 340, open: "usage"}},
    },
  }));
  const dockBox = await page.locator("#dk-dock-col").boundingBox();
  const hHdr = await page.locator(".hp-root .hp-header").boundingBox();
  await page.mouse.move(hHdr.x + 40, hHdr.y + 10);
  await page.mouse.down();
  await page.mouse.move(dockBox.x - 6, 200, {steps: 8});
  await page.waitForTimeout(600);
  const dragHint = await page.evaluate(() => {
    const h = document.querySelector(".dk-hint");
    return {vis: !!(h && getComputedStyle(h).display !== "none"), slot: h ? h.getAttribute("data-dk-hint-slot") : null};
  });
  await page.mouse.up();
  await page.waitForTimeout(120);
  const afterBesideDrop = await page.evaluate(() => ({
    slotCount: document.querySelectorAll("#dk-dock-col .dk-slot").length,
    hpSlot: window.__dcDock.slotOf("health"),
    upSlot: window.__dcDock.slotOf("usage"),
    hpOpen: document.querySelector(".hp-root").classList.contains("dk-open"),
    upOpen: document.querySelector(".up-root").classList.contains("dk-open"),
  }));
  check("dragging a floating panel to left edge of existing dock shows left hint and docks beside it",
    dragHint.vis && dragHint.slot === "left" &&
    afterBesideDrop.slotCount === 2 && afterBesideDrop.hpSlot === "left" && afterBesideDrop.upSlot === "right" &&
    afterBesideDrop.hpOpen && afterBesideDrop.upOpen && errors.length === 0,
    JSON.stringify({dragHint, afterBesideDrop, errors}));
  await context.close();
}

async function main() {
  staticChecks();
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  try {
    await tests(browser);
  } finally {
    await browser.close();
  }
  for (const r of results) console.log(r.filter(Boolean).join("  "));
  const fails = results.filter(r => r[0] === "FAIL").length;
  console.log(results.length + " checks, " + (fails ? fails + " FAILED" : "all passed"));
  process.exitCode = fails ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
