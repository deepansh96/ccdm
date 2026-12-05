// Headless checks for AgentsPanel v1.1.0 (plain browser, fake BetterDiscord, ReadStateStore, real PinnedChannels).
// Usage: PW=<playwright-core> CHROME=<headless shell> SHOT_DIR=<dir> SHOT_PREFIX=<p> node agents/harness/run.js [--video]
const path = require("path"), fs = require("fs");
const {execFileSync} = require("child_process");
const {chromium} = require(process.env.PW || "playwright-core");

const AGENTS = path.resolve(__dirname, "..");
const REPO = path.resolve(AGENTS, "..");
const SHOTS = process.env.SHOT_DIR || path.join(AGENTS, "shots");
const PREFIX = process.env.SHOT_PREFIX || "";
const PAGE = "file://" + path.join(__dirname, "harness.html");

const SRC = fs.readFileSync(path.join(AGENTS, "AgentsPanel.plugin.js"), "utf8");
const PINS_SRC = fs.readFileSync(path.join(REPO, "pins", "PinnedChannels.plugin.js"), "utf8");
const READER_SRC = fs.readFileSync(path.join(REPO, "reader", "ReplyReader.plugin.js"), "utf8");
const FIXTURE_RAW = fs.readFileSync(path.join(__dirname, "state.json"), "utf8");
const FIXTURE = JSON.parse(FIXTURE_RAW);
const NOW = Date.parse(FIXTURE.generated_at) + 8000; // 8 s after generated_at (fresh)

// Helper: build an offline inline SVG body for Playwright route mocking of media.discordapp.net thumbnails.
function makeThumbSvg(bg, accent, label) {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120" viewBox="0 0 160 120">' +
    '<rect width="160" height="120" fill="' + bg + '"/>' +
    '<rect x="10" y="14" width="140" height="16" rx="4" fill="' + accent + '" opacity="0.28"/>' +
    '<rect x="10" y="40" width="95" height="9" rx="3" fill="#ffffff" opacity="0.25"/>' +
    '<rect x="10" y="56" width="124" height="9" rx="3" fill="#ffffff" opacity="0.18"/>' +
    '<text x="12" y="98" fill="' + accent + '" font-family="sans-serif" font-size="12" font-weight="700">' + label + '</text>' +
    '</svg>';
}

const results = [];
const check = (name, ok, extra) => {
  results.push([ok ? "PASS" : "FAIL", name, ok ? "" : String(extra === undefined ? "" : extra).slice(0, 600)]);
};
const overlap = (a, b) => !!(a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height);

async function open(browser, opts = {}) {
  const viewport = opts.viewport || {width: 1480, height: 900};
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: opts.scale || 1,
    timezoneId: opts.timezoneId || "UTC",
    reducedMotion: opts.reduced ? "reduce" : "no-preference",
  });
  await context.addInitScript(ap => { window.__AP = ap; }, {
    src: SRC,
    pinsSrc: opts.withPins ? PINS_SRC : null,
    bootPinsFirst: !!opts.bootPinsFirst,
    bootPinsAfter: !!opts.bootPinsAfter,
    fileContent: opts.fileContent !== undefined ? opts.fileContent : FIXTURE_RAW,
    mtimeMs: opts.mtimeMs || 1000,
    now: opts.now !== undefined ? opts.now : NOW,
    selected: opts.selected || "204",
    unread: opts.unread || ["201", "202", "211"],
    store: opts.store || {},
    otherOrbs: !!opts.otherOrbs,
    pane: !!opts.pane,
    boxMode: opts.boxMode || "ok",
    hidden: !!opts.hidden,
    cursor: !!opts.cursor,
    noReadState: !!opts.noReadState,
    navMode: opts.navMode || "keys",
    messagesByChannel: opts.messagesByChannel || null,
    messagesMeta: opts.messagesMeta || null,
    olderPool: opts.olderPool || null,
    evictOnFetch: !!opts.evictOnFetch,
    currentUser: opts.currentUser || null,
    boot: opts.boot !== false,
  });
  const page = await context.newPage();
  // Fulfill mocked https media URLs locally with zero external network traffic.
  await page.route(/^https?:\/\/(media\.discordapp\.net|cdn\.discordapp\.com|images\.example\.test)\//, route => {
    const url = route.request().url();
    const label = decodeURIComponent((url.match(/\/([^/?#]+)(?:\?|$)/) || ["", "Preview"])[1]).slice(0, 14);
    const isVid = /\.mp4\b/i.test(url);
    const svg = makeThumbSvg(isVid ? "#251b2e" : "#152533", isVid ? "#c49bff" : "#58a6ff", label);
    route.fulfill({status: 200, contentType: "image/svg+xml", body: svg});
  });
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(PAGE);
  await page.waitForTimeout(opts.wait === undefined ? 180 : opts.wait);
  return {context, page, errors};
}

const rect = (page, sel) => page.evaluate(s => {
  const n = document.querySelector(s);
  if (!n) return null;
  const r = n.getBoundingClientRect();
  return {x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height)};
}, sel);

function staticChecks() {
  const code = SRC.replace(/const CSS = `[\s\S]*?`;/, "");
  const css = (SRC.match(/const CSS = `([\s\S]*?)`;/) || [])[1] || "";
  check("metadata: @name AgentsPanel @version 1.5.3", /@name AgentsPanel\b/.test(SRC) && /@version 1\.5\.3\b/.test(SRC));
  check("source: no innerHTML / outerHTML / insertAdjacentHTML / document.write", !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
  check("source: no network APIs", !/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|BdApi\.Net|https?:\/\/(?!www\.w3\.org)/.test(code));
  check("source: only fs and path via require()", [...code.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map(m => m[1]).sort().join(",") === "fs,path");
  check("source: single setInterval and POLL_MS >= 5000", (code.match(/\bsetInterval\s*\(/g) || []).length === 1 && Number((code.match(/const POLL_MS = (\d+)/) || [])[1]) >= 5000);
  check("source: no whole-document MutationObserver", !/\.observe\(\s*document(?:\.body)?\s*,/.test(code));
  check("source: no reminders / next_reminder_at / last_agent_reply_at fields", !/next_reminder_at|last_agent_reply_at|\.reminders\b/.test(code));
  check("css: no backdrop-filter and no infinite animation in main panel CSS", !/backdrop-filter/.test(css) && !/infinite/.test(css));
  check("dots css: only opacity pulse animation, disabled under prefers-reduced-motion",
    /@keyframes ccdm-pulse \{ 0%, 100% \{ opacity: 1; \} 50% \{ opacity: 0\.35; \} \}/.test(code) &&
    /prefers-reduced-motion: reduce[\s\S]*animation: none !important/.test(code));

  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const bad = [];
  let i = 0, buf = "";
  while (i < clean.length) {
    const ch = clean[i++];
    if (ch === "{") {
      const sel = buf.trim(); buf = "";
      if (sel.startsWith("@media") || sel.startsWith("@keyframes")) continue;
      for (const s of sel.split(",")) {
        const trimmed = s.trim();
        const isApScoped = /^(html\[data-cv-nosidebar\] )?\.ap-(root|strip|nav-card|toasts|cmdbar|builder|cb-menu|cb-editor|where)\b/.test(trimmed);
        const isStripHeader = /^(?:section|div)\[class\*="(?:title|upperContainer|children)_"\]:has\((?:> )?\.ap-strip\)$/.test(trimmed);
        if (!isApScoped && !isStripHeader) bad.push(trimmed);
      }
      let d = 1;
      while (d && i < clean.length) { const c = clean[i++]; if (c === "{") d++; else if (c === "}") d--; }
    } else if (ch === "}") { buf = ""; }
    else buf += ch;
  }
  check("css: every selector scoped under .ap-root, .ap-strip, .ap-nav-card, .ap-toasts, .ap-cmdbar, .ap-builder, .ap-cb-menu, .ap-cb-editor, or .ap-where", bad.length === 0, bad.join(" | "));
}

async function dockBadgeAndReadSplit(browser) {
  // Fixture: Problems=4 (208 stuck, 209 unanswered stopped, 207 unanswered queued, 206 failed),
  // New reply=2 (201, 202 unread & <= 3d), Read your-turn=1 (203), Older=3 (211 >3d even though unread!, 210 paused, 212 idle),
  // Working=2 (204, 205), Project channels=2 (301, 302).
  // Badge MUST be Problems (4) + New reply (2) = 6 (excludes read 203, older 211, working 204/205, channels 301/302!).
  const {context, page, errors} = await open(browser, {otherOrbs: true});
  const orb = await rect(page, ".ap-orb");
  const otherRects = await page.evaluate(() => [...document.querySelectorAll(".fake-orb")].map(n => {
    const r = n.getBoundingClientRect();
    return {cls: n.className, x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height)};
  }));
  check("first start: collapsed 32x32 dock button in server header", orb && orb.width === 32 && orb.height === 32 && orb.y === 42, JSON.stringify(orb));
  check("dock button sits left of Controls/Health/Usage with zero overlap", orb && orb.x === 176 && !otherRects.some(r => overlap(orb, r)), JSON.stringify({orb, otherRects}));

  const badge = await page.evaluate(() => {
    const b = document.querySelector(".ap-orb-badge");
    return b ? {text: b.textContent.trim(), cls: b.className} : null;
  });
  check("badge = New reply (2) + Problems (4) = 6 (excludes read your-turn, older, working, channels)", badge && badge.text === "6" && badge.cls.includes("ap-orb-badge-red"), JSON.stringify(badge));

  // Mark 201 as read via ReadStateStore -> badge drops immediately from 6 to 5!
  await page.evaluate(() => window.__setUnread("201", false));
  await page.waitForTimeout(160);
  const badgeAfterRead = await page.evaluate(() => document.querySelector(".ap-orb-badge").textContent.trim());
  check("ReadStateStore marking thread 201 read drops badge from 6 to 5 immediately", badgeAfterRead === "5", badgeAfterRead);

  // Hover card shows summary without taking pointer events
  await page.mouse.move(orb.x + 16, orb.y + 16);
  await page.waitForTimeout(180);
  const card = await page.evaluate(() => {
    const c = document.querySelector(".ap-card");
    const cs = c && getComputedStyle(c);
    return c ? {vis: cs.visibility, pe: cs.pointerEvents, text: c.innerText.replace(/\s+/g, " ")} : null;
  });
  check("hover card visible, pointer-events: none, shows problems + new reply counts",
    card && card.vis === "visible" && card.pe === "none" && card.text.includes("4 problems") && card.text.includes("1 new"), JSON.stringify(card));

  // Sidebar hidden -> moves to title bar at x 270
  await page.evaluate(() => document.documentElement.setAttribute("data-cv-nosidebar", ""));
  await page.waitForTimeout(80);
  const barOrb = await rect(page, ".ap-root");
  check("sidebar hidden: docked orb moves into title bar at x 270, y 4, 24x24", barOrb && barOrb.x === 270 && barOrb.y === 4 && barOrb.width === 24 && barOrb.height === 24, JSON.stringify(barOrb));
  await page.evaluate(() => document.documentElement.removeAttribute("data-cv-nosidebar"));

  // Only read your-turn + working left (0 problems, 0 unread) -> badge hidden (0), ring turns BLUE (unified working colour)!
  const onlyReadAndWork = JSON.parse(FIXTURE_RAW);
  onlyReadAndWork.conversations = onlyReadAndWork.conversations.filter(c => ["203", "204", "301"].includes(c.channel_id));
  await page.evaluate(raw => { window.__setFile(raw, 2000); window.plugin.tick(); }, JSON.stringify(onlyReadAndWork));
  const noBadge = await page.evaluate(() => ({badge: document.querySelector(".ap-orb-badge"), cls: document.querySelector(".ap-orb").className}));
  check("badge hidden when only read your-turn + working + project channel remain; ring is blue (unified working colour)", !noBadge.badge && noBadge.cls.includes("ap-orb-blue"), JSON.stringify(noBadge));

  // Only unread new reply (no problems) -> GREEN ring + GREEN badge = 1 (unified your-turn/new-reply colour)
  const onlyNew = JSON.parse(FIXTURE_RAW);
  onlyNew.conversations = onlyNew.conversations.filter(c => c.channel_id === "202");
  await page.evaluate(raw => { window.__setFile(raw, 2500); window.plugin.tick(); }, JSON.stringify(onlyNew));
  const greenOrb = await page.evaluate(() => ({
    badge: document.querySelector(".ap-orb-badge").textContent,
    badgeCls: document.querySelector(".ap-orb-badge").className,
    cls: document.querySelector(".ap-orb").className,
  }));
  check("only new reply (no problems) shows green ring and green badge = 1 (unified colour legend)",
    greenOrb.badge === "1" && greenOrb.badgeCls.includes("ap-orb-badge-green") && greenOrb.cls.includes("ap-orb-green"), JSON.stringify(greenOrb));

  check("no page errors (dockBadgeAndReadSplit)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function fiveGroupsSortingAndJump(browser) {
  const {context, page, errors} = await open(browser, {store: {AgentsPanel: {state: {collapsed: false, right: 28, y: 92}}}});

  // Check exact 5 groups, exact order, exact default fold states
  const sections = await page.evaluate(() => [...document.querySelectorAll(".ap-section")].map(s => ({
    key: s.getAttribute("data-fold"),
    label: s.querySelector(".ap-sec-label").textContent,
    count: s.querySelector(".ap-count").textContent,
    expanded: s.getAttribute("aria-expanded"),
  })));
  check("5 panel groups in exact order: Problems, New reply, Working, Your turn (seen), Older",
    JSON.stringify(sections.map(s => s.label)) === JSON.stringify(["Problems", "New reply", "Working", "Your turn (seen)", "Older"]),
    JSON.stringify(sections));
  check("default fold states: Problems/New reply/Working open; Your turn (seen) and Older collapsed",
    sections[0].expanded === "true" && sections[1].expanded === "true" && sections[2].expanded === "true" &&
    sections[3].expanded === "false" && sections[4].expanded === "false", JSON.stringify(sections));
  check("group counts: Problems=4, New reply=2, Working=2, Your turn (seen)=1, Older=3 (project channels excluded)",
    sections.map(s => s.count).join(",") === "4,2,2,1,3", JSON.stringify(sections));

  // Verify project channels 301 & 302 do NOT appear anywhere in panel (even after expanding all groups)
  await page.locator('.ap-section[data-fold="read"]').click();
  await page.locator('.ap-section[data-fold="older"]').click();
  const idsByGroup = await page.evaluate(() => {
    const out = {};
    let cur = null;
    for (const node of document.querySelector(".ap-body").children) {
      if (node.classList.contains("ap-section")) { cur = node.getAttribute("data-fold"); out[cur] = []; }
      else if (node.classList.contains("ap-row") && cur) out[cur].push(node.getAttribute("data-channel-id"));
    }
    return out;
  });
  const allShownIds = Object.values(idsByGroup).flat();
  check("project channels 301 & 302 never appear in any panel group", !allShownIds.includes("301") && !allShownIds.includes("302"), JSON.stringify(allShownIds));
  check("Problems order: stuck (208), unanswered (209, 207), failed (206)", JSON.stringify(idsByGroup.problems) === JSON.stringify(["208", "209", "207", "206"]), JSON.stringify(idsByGroup.problems));
  check("New reply sorted longest wait first: 201 (2h 10m) > 202 (45m)", JSON.stringify(idsByGroup.newReply) === JSON.stringify(["201", "202"]), JSON.stringify(idsByGroup.newReply));
  check("Working sorted by start (oldest first): 205 (18m) > 204 (12m)", JSON.stringify(idsByGroup.working) === JSON.stringify(["205", "204"]), JSON.stringify(idsByGroup.working));
  const titleOrder = await page.evaluate(() => {
    const row = document.querySelector('.ap-row[data-channel-id="201"] .ap-row-title');
    if (!row) return null;
    const kids = [...row.children];
    const nameEl = row.querySelector(".ap-row-name"), projEl = row.querySelector(".ap-row-proj");
    return {
      order: kids.map(k => k.className),
      text: row.textContent,
      nameWeight: Number(getComputedStyle(nameEl).fontWeight),
      projWeight: Number(getComputedStyle(projEl).fontWeight),
    };
  });
  check("row title shows thread name first (bold) then channel/project secondary",
    titleOrder && titleOrder.order[0] === "ap-row-name" && titleOrder.order[2] === "ap-row-proj" &&
    titleOrder.text.startsWith("stripe-webhook-retry") && titleOrder.text.includes("billing-api") &&
    titleOrder.nameWeight > titleOrder.projWeight, JSON.stringify(titleOrder));

  // Reading an older unread thread (201, waiting 2h 10m) moves it to the TOP of Your turn (seen), above 203 (waiting 15m)
  await page.evaluate(() => { window.__setUnread("201", false); });
  await page.waitForTimeout(450);
  const readAfter201 = await page.evaluate(() => {
    const out = [];
    let inRead = false;
    for (const node of document.querySelector(".ap-body").children) {
      if (node.classList.contains("ap-section")) inRead = node.getAttribute("data-fold") === "read";
      else if (inRead && node.classList.contains("ap-row")) out.push(node.getAttribute("data-channel-id"));
    }
    return out;
  });
  // Next, reading 202 puts 202 above 201 and 203 (most recently seen on top)
  await page.evaluate(() => {
    window.plugin.noteSeen("202", Date.now() + 2000);
    window.__setUnread("202", false);
  });
  await page.waitForTimeout(450);
  const readAfter202 = await page.evaluate(() => {
    const out = [];
    let inRead = false;
    for (const node of document.querySelector(".ap-body").children) {
      if (node.classList.contains("ap-section")) inRead = node.getAttribute("data-fold") === "read";
      else if (inRead && node.classList.contains("ap-row")) out.push(node.getAttribute("data-channel-id"));
    }
    return out;
  });
  check("Your turn (seen) puts the most recently seen thread on top (201 -> [201,203], then 202 -> [202,201,203])",
    JSON.stringify(readAfter201) === JSON.stringify(["201", "203"]) &&
    JSON.stringify(readAfter202) === JSON.stringify(["202", "201", "203"]),
    JSON.stringify({readAfter201, readAfter202}));
  // Restore unread state for remaining checks in this test
  await page.evaluate(() => {
    window.plugin.state.seenAt = {};
    window.__setUnread("201", true);
    window.__setUnread("202", true);
  });
  await page.waitForTimeout(450);

  // Cmd+J cycles through New reply threads (201 -> 202 -> wraps to 201 when unread, and toasts when none)
  await page.evaluate(() => { window.__nav.length = 0; window.__toasts.length = 0; });
  await page.keyboard.press("Meta+KeyJ");
  await page.waitForTimeout(50);
  await page.keyboard.press("Meta+KeyJ");
  await page.waitForTimeout(50);
  await page.keyboard.press("Meta+KeyJ");
  await page.waitForTimeout(50);
  const cmdJ = await page.evaluate(() => window.__nav.slice());
  check("Cmd+J cycles through New reply threads (201 -> 202 -> wraps to 201)",
    cmdJ.length === 3 && cmdJ[0].endsWith("/201") && cmdJ[1].endsWith("/202") && cmdJ[2].endsWith("/201"),
    JSON.stringify(cmdJ));

  // Cmd+J when no new replies shows a quiet toast and does not navigate
  await page.evaluate(() => {
    window.__nav.length = 0;
    window.__toasts.length = 0;
    window.__setUnread("201", false);
    window.__setUnread("202", false);
  });
  await page.waitForTimeout(450);
  await page.keyboard.press("Meta+KeyJ");
  await page.waitForTimeout(50);
  const cmdJEmpty = await page.evaluate(() => ({navs: window.__nav.length, toasts: window.__toasts.map(t => t.text)}));
  check("Cmd+J with no new replies shows 'No new replies' toast and does not navigate",
    cmdJEmpty.navs === 0 && cmdJEmpty.toasts.some(m => /No new replies/.test(m)),
    JSON.stringify(cmdJEmpty));

  // Sidebar auto-scroll: when jumping to an off-screen thread row, the channel list scrolls to bring it into view
  const scrollCheck = await page.evaluate(async () => {
    const nav = document.querySelector('nav[aria-label*="Channels"]');
    nav.style.height = "160px";
    nav.style.overflowY = "auto";
    // Add spacer items so row 205 sits far below the 160px viewport
    const spacer = document.createElement("div");
    spacer.id = "test-sidebar-spacer";
    spacer.style.height = "600px";
    const row205 = document.querySelector('[data-list-item-id="channels___205"]');
    nav.insertBefore(spacer, row205.closest("li") || row205);
    nav.scrollTop = 0;
    const beforeTop = nav.scrollTop;
    const beforeRect = row205.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();
    const offBefore = beforeRect.bottom > navRect.bottom;
    window.plugin.scrollSidebarToChannel("205");
    await new Promise(r => setTimeout(r, 650));
    const afterTop = nav.scrollTop;
    const afterRect = row205.getBoundingClientRect();
    const inViewAfter = afterRect.top >= navRect.top - 2 && afterRect.bottom <= navRect.bottom + 2;
    // Cleanup spacer and restore unread/selected state
    spacer.remove();
    nav.style.height = "";
    nav.style.overflowY = "";
    nav.scrollTop = 0;
    return {beforeTop, afterTop, offBefore, inViewAfter};
  });
  check("sidebar auto-scroll brings an off-screen jumped thread row into view",
    scrollCheck.offBefore && scrollCheck.afterTop > scrollCheck.beforeTop && scrollCheck.inViewAfter,
    JSON.stringify(scrollCheck));

  // Restore state for subsequent checks
  await page.evaluate(() => {
    window.plugin.state.seenAt = {};
    window.__setUnread("201", true);
    window.__setUnread("202", true);
    window.__selectChannel("204");
    window.__nav.length = 0;
  });
  await page.waitForTimeout(450);
  check("Your turn (read) holds read recent thread 203", JSON.stringify(idsByGroup.read) === JSON.stringify(["203"]), JSON.stringify(idsByGroup.read));
  check("Older holds >3d thread 211 + paused 210 + idle 212",
    idsByGroup.older.includes("211") && idsByGroup.older.includes("210") && idsByGroup.older.includes("212") && idsByGroup.older.length === 3, JSON.stringify(idsByGroup.older));

  // Unread bold vs read dim styling + stop_reason in tooltip only
  const rowStyles = await page.evaluate(() => {
    const r201 = document.querySelector('.ap-row[data-channel-id="201"]');
    const r202 = document.querySelector('.ap-row[data-channel-id="202"]');
    const r203 = document.querySelector('.ap-row[data-channel-id="203"]');
    return {
      u201: r201.classList.contains("ap-row-unread"),
      u202Tag: r202.querySelector(".ap-row-tag") ? r202.querySelector(".ap-row-tag").textContent : null,
      u202Text: r202.innerText,
      u202Tip: r202.querySelector(".ap-row-main").title,
      d203: r203.classList.contains("ap-row-dim"),
    };
  });
  check("New reply row is bold (.ap-row-unread); Read row is dim (.ap-row-dim)", rowStyles.u201 && rowStyles.d203, JSON.stringify(rowStyles));
  check("stopped your-turn row 202 puts stop reason in tooltip in plain English, with 'wakes on reply' tag",
    rowStyles.u202Tag === "wakes on reply" && !/crashed/i.test(rowStyles.u202Text) && /Agent stopped unexpectedly/i.test(rowStyles.u202Tip),
    JSON.stringify(rowStyles));

  // Live ReadStateStore transition moves 201 from New reply -> Your turn (read)
  await page.evaluate(() => window.__setUnread("201", false));
  await page.waitForTimeout(160);
  const afterRead = await page.evaluate(() => ({
    newCount: document.querySelector('.ap-section[data-fold="newReply"] .ap-count').textContent,
    readCount: document.querySelector('.ap-section[data-fold="read"] .ap-count').textContent,
    r201Dim: document.querySelector('.ap-row[data-channel-id="201"]').classList.contains("ap-row-dim"),
  }));
  check("reading thread 201 moves it from New reply to Your turn (read) with dim styling",
    afterRead.newCount === "1" && afterRead.readCount === "2" && afterRead.r201Dim, JSON.stringify(afterRead));

  // Jump checks: direct (201), via parent_channel_id (205), unknown guild fallback (203)
  await page.locator('.ap-row[data-channel-id="201"] .ap-row-main').click();
  await page.locator('.ap-row[data-channel-id="205"] .ap-row-main').click();
  const tip203 = await page.locator('.ap-row[data-channel-id="203"] .ap-row-main').getAttribute("title");
  await page.locator('.ap-row[data-channel-id="203"] .ap-row-main').click();
  const jumpRes = await page.evaluate(() => ({nav: window.__nav.slice(), toasts: window.__toasts.slice()}));
  check("jump: 201 direct, 205 via parent_channel_id 1002 -> '/channels/100/205'",
    jumpRes.nav[0] === "/channels/100/201" && jumpRes.nav[1] === "/channels/100/205", JSON.stringify(jumpRes));
  check("jump: unknown guild 203 falls back gracefully (tooltip + toast, no nav)",
    /Server unknown/i.test(tip203) && jumpRes.nav.length === 2 && jumpRes.toasts.some(t => /Discord does not have this channel/i.test(t.text)), JSON.stringify({tip203, jumpRes}));

  // Drag header & resize grip & Escape collapse
  const boxBefore = await rect(page, ".ap-root");
  const hdr = await rect(page, ".ap-header");
  await page.mouse.move(hdr.x + 60, hdr.y + 14);
  await page.mouse.down();
  await page.mouse.move(hdr.x - 40, hdr.y + 30, {steps: 5});
  await page.mouse.up();
  const boxMoved = await rect(page, ".ap-root");
  check("dragging header moves panel", Math.abs(boxMoved.x - (boxBefore.x - 100)) <= 4, JSON.stringify({boxBefore, boxMoved}));

  const grip = await rect(page, ".ap-grip");
  await page.mouse.move(grip.x + 10, grip.y + 10);
  await page.mouse.down();
  await page.mouse.move(grip.x + 40, grip.y + 30, {steps: 4});
  await page.mouse.up();
  const boxResized = await rect(page, ".ap-root");
  check("dragging resize grip resizes panel", boxResized.width >= boxMoved.width + 30, JSON.stringify({boxMoved, boxResized}));

  await page.locator(".ap-header").focus();
  await page.keyboard.press("Escape");
  check("Escape collapses panel back to dock", await page.evaluate(() => document.querySelector(".ap-root").classList.contains("ap-collapsed")));

  check("no page errors (fiveGroupsSortingAndJump)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function filterSnoozeAndSettings(browser) {
  const {context, page, errors} = await open(browser, {store: {AgentsPanel: {state: {collapsed: false}}}});

  // Filter expands collapsed groups that match (e.g. searching "push-tokens" finds 203 inside Your turn (read))
  const input = page.locator(".ap-filter");
  await input.click();
  await page.keyboard.type("push-tokens");
  const matched = await page.evaluate(() => [...document.querySelectorAll(".ap-row")].map(r => r.getAttribute("data-channel-id")));
  check("filter box searches across collapsed groups ('push-tokens' reveals 203)", JSON.stringify(matched) === JSON.stringify(["203"]), JSON.stringify(matched));

  await page.evaluate(() => window.plugin.tick());
  check("filter preserves focus and value across refresh", await page.evaluate(() => document.activeElement.classList.contains("ap-filter") && document.activeElement.value === "push-tokens"));

  await input.fill("zzz-no-match");
  const noMatch = await page.locator(".ap-body").innerText();
  check("zero-match filter shows plain-word empty state", /No threads match/.test(noMatch), noMatch);

  await page.locator(".ap-filter-clear").click();
  check("clear filter button restores visible rows", (await page.locator(".ap-row").count()) === 8); // Problems(4) + New(2) + Working(2)

  // Snooze key includes channel_id|status|turn_end_seen|working_since (Finding 4)
  await page.locator('.ap-row[data-channel-id="201"] .ap-row-hide').click();
  const snoozed = await page.evaluate(() => ({
    has201: !!document.querySelector('.ap-row[data-channel-id="201"]'),
    key: window.__store.AgentsPanel.state.snoozed["201"],
    btn: document.querySelector(".ap-hidden-btn").textContent,
  }));
  check("snooze key includes status + turn_end_seen + working_since and hides row 201",
    !snoozed.has201 && snoozed.key === "201|your-turn|2026-12-02T07:50:00Z|2026-12-02T07:10:00Z" && snoozed.btn === "1 hidden · Show", JSON.stringify(snoozed));

  // Unchanged turn_end_seen (even if context_pct changes) keeps row snoozed
  const sameTurn = JSON.parse(FIXTURE_RAW);
  sameTurn.conversations.find(c => c.channel_id === "201").context_pct = 75;
  await page.evaluate(raw => { window.__setFile(raw, 3000); window.plugin.tick(); }, JSON.stringify(sameTurn));
  check("same turn_end_seen keeps row snoozed", await page.evaluate(() => !document.querySelector('.ap-row[data-channel-id="201"]')));

  // Next turn updates turn_end_seen -> row automatically reappears!
  const nextTurn = JSON.parse(FIXTURE_RAW);
  nextTurn.conversations.find(c => c.channel_id === "201").turn_end_seen = "2026-12-02T10:02:00Z";
  nextTurn.conversations.find(c => c.channel_id === "201").waiting_since = "2026-12-02T10:02:00Z";
  await page.evaluate(raw => { window.__setFile(raw, 4000); window.plugin.tick(); }, JSON.stringify(nextTurn));
  check("next turn (new turn_end_seen) brings snoozed row 201 back automatically",
    await page.evaluate(() => !!document.querySelector('.ap-row[data-channel-id="201"]') && document.querySelector(".ap-hidden-btn").classList.contains("ap-off")));

  // Manual unhide all
  await page.locator('.ap-row[data-channel-id="202"] .ap-row-hide').click();
  await page.locator(".ap-hidden-btn").click();
  check("clicking 'hidden · Show' unhides snoozed rows manually", await page.evaluate(() => !!document.querySelector('.ap-row[data-channel-id="202"]')));

  // Strip & Badge footer toggles
  await page.locator('[data-act="toggle-strip"]').click();
  check("Strip toggle off removes strip", (await page.locator(".ap-strip").count()) === 0);
  await page.locator('[data-act="toggle-strip"]').click();
  check("Strip toggle on restores strip", (await page.locator(".ap-strip").count()) === 1);

  await page.locator('[data-act="toggle-badge"]').click();
  await page.locator('[data-act="collapse"]').click();
  check("Badge toggle off hides dock badge", await page.evaluate(() => !document.querySelector(".ap-orb-badge") && window.__store.AgentsPanel.state.showBadge === false));

  check("no page errors (filterSnoozeAndSettings)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function stripAndCompactRules(browser) {
  const {context, page, errors} = await open(browser, {selected: "204", pane: true});

  const stripInfo = () => page.evaluate(() => {
    const s = document.querySelector(".ap-strip");
    if (!s) return null;
    const ctx = s.querySelector(".ap-ctx");
    const mod = s.querySelector(".ap-strip-model");
    const logo = mod ? mod.querySelector("svg.ap-strip-logo") : null;
    const txt = mod ? mod.querySelector(".ap-strip-model-txt") : null;
    const lr = logo ? logo.getBoundingClientRect() : null;
    const tr = txt ? txt.getBoundingClientRect() : null;
    return {
      kind: s.getAttribute("data-kind"),
      status: s.getAttribute("data-status"),
      hasStatusEl: !!s.querySelector(".ap-strip-st, .ap-strip-dot, .ap-strip-word"),
      model: mod ? mod.textContent : null,
      modelTitle: mod ? mod.title : null,
      modelAria: mod ? mod.getAttribute("aria-label") : null,
      logoProvider: logo ? logo.getAttribute("data-provider") : null,
      logoWidth: lr ? Math.round(lr.width) : 0,
      logoHeight: lr ? Math.round(lr.height) : 0,
      logoDeltaY: lr && tr ? Math.abs((lr.top + lr.height / 2) - (tr.top + tr.height / 2)) : null,
      logoShapes: logo ? logo.querySelectorAll("path, circle").length : 0,
      logoHasGrad: logo ? !!logo.querySelector("linearGradient") : false,
      ctxClass: ctx ? ctx.className : null,
      ctxPct: ctx ? ctx.querySelector(".ap-ctx-pct").textContent : null,
    };
  });

  // 204: working (claude), inline Claude SVG logo, drops redundant 'claude ·' prefix, keeps provider in tooltip/aria, green 52%
  let s = await stripInfo();
  check("strip (working, claude): inline Claude SVG logo aligned, drops 'claude ·' prefix, keeps provider in title/aria, green 52%",
    s && !s.hasStatusEl && s.status === "working" &&
    s.logoProvider === "claude" && s.logoWidth === 14 && s.logoHeight === 14 && s.logoShapes >= 2 && s.logoDeltaY <= 2 &&
    s.model === "opus-4-5 · high · work-max" &&
    s.modelTitle === "claude · opus-4-5 · high · work-max" && s.modelAria === "claude · opus-4-5 · high · work-max" &&
    s.ctxClass.includes("ap-ctx-ok") && s.ctxPct === "52%", JSON.stringify(s));

  // Item 11: clicking context bar while WORKING inserts "queue compact using tmux send keys" without sending!
  await page.locator(".ap-strip .ap-ctx").click();
  await page.waitForTimeout(80);
  let comp = await page.evaluate(() => ({
    inserts: window.__inserts.slice(),
    sends: window.__sends,
    mainText: document.getElementById("main-box").innerText.trim(),
    paneText: document.getElementById("pane-box").innerText.trim(),
  }));
  check("compact click while working inserts 'queue compact using tmux send keys' without sending or touching side pane",
    comp.inserts.length === 1 && comp.inserts[0].box === "main-box" && comp.inserts[0].text === "queue compact using tmux send keys" &&
    comp.sends === 0 && comp.paneText === "", JSON.stringify(comp));

  // 201: your-turn (live) -> no status/dot, amber 74%, compact click inserts "/compact"!
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; window.__selectChannel("201"); });
  s = await stripInfo();
  check("strip (your-turn live): no status/dot, full model label, amber 74%",
    s && !s.hasStatusEl && s.status === "your-turn" && s.model && s.ctxClass.includes("ap-ctx-amber") && s.ctxPct === "74%", JSON.stringify(s));
  await page.locator(".ap-strip .ap-ctx").click();
  await page.waitForTimeout(80);
  comp = await page.evaluate(() => ({last: window.__inserts[window.__inserts.length - 1], sends: window.__sends}));
  check("compact click while not working inserts '/compact' without sending",
    comp.last && comp.last.text === "/compact" && comp.sends === 0, JSON.stringify(comp));

  // 202: your-turn (stopped, codex) -> OpenAI bloom SVG logo, drops redundant 'codex ·', red 88%
  await page.evaluate(() => window.__selectChannel("202"));
  s = await stripInfo();
  check("strip (your-turn stopped, codex): inline Codex SVG logo aligned, drops 'codex ·', keeps provider in title/aria, red 88%",
    s && !s.hasStatusEl && s.status === "your-turn" &&
    s.logoProvider === "codex" && s.logoWidth === 14 && s.logoHeight === 14 && s.logoShapes >= 1 && s.logoDeltaY <= 2 &&
    s.model === "gpt-5-codex · high · dev-pro" &&
    s.modelTitle.startsWith("codex · gpt-5-codex · high · dev-pro") && s.modelAria === "codex · gpt-5-codex · high · dev-pro" &&
    s.ctxClass.includes("ap-ctx-red") && s.ctxPct === "88%", JSON.stringify(s));

  // 205: working (gemini) -> Gemini 4-point sparkle SVG logo with gradient, drops redundant 'gemini ·'
  await page.evaluate(() => window.__selectChannel("205"));
  s = await stripInfo();
  check("strip (working, gemini): inline Gemini sparkle SVG logo aligned, drops 'gemini ·', keeps provider in title/aria",
    s && !s.hasStatusEl && s.status === "working" &&
    s.logoProvider === "gemini" && s.logoWidth === 14 && s.logoHeight === 14 && s.logoHasGrad && s.logoShapes >= 1 && s.logoDeltaY <= 2 &&
    s.model === "2.5-pro · medium · gcp-1" &&
    s.modelTitle === "gemini · 2.5-pro · medium · gcp-1" && s.modelAria === "gemini · 2.5-pro · medium · gcp-1", JSON.stringify(s));

  // 208: stuck -> data-status="stuck", no status/dot
  await page.evaluate(() => window.__selectChannel("208"));
  s = await stripInfo();
  check("strip (stuck): data-status='stuck', no status/dot", s && !s.hasStatusEl && s.status === "stuck", JSON.stringify(s));

  // 209: unanswered (stopped) -> data-status="unanswered", no status/dot
  await page.evaluate(() => window.__selectChannel("209"));
  s = await stripInfo();
  check("strip (unanswered stopped): data-status='unanswered', no status/dot", s && !s.hasStatusEl && s.status === "unanswered", JSON.stringify(s));

  // 207: unanswered (queued) -> no context bar, no status/dot
  await page.evaluate(() => window.__selectChannel("207"));
  s = await stripInfo();
  check("strip (unanswered queued): no context bar, no status/dot", s && !s.hasStatusEl && s.status === "unanswered" && s.ctxClass === null, JSON.stringify(s));

  // 206: failed -> data-status="failed", red 91%
  await page.evaluate(() => window.__selectChannel("206"));
  s = await stripInfo();
  check("strip (failed): data-status='failed', red 91%", s && !s.hasStatusEl && s.status === "failed" && s.ctxClass.includes("ap-ctx-red"), JSON.stringify(s));

  // 210: paused -> data-status="paused", no status/dot
  await page.evaluate(() => window.__selectChannel("210"));
  s = await stripInfo();
  check("strip (paused): data-status='paused', no status/dot", s && !s.hasStatusEl && s.status === "paused", JSON.stringify(s));

  // 212: idle -> data-status="idle", no status/dot
  await page.evaluate(() => window.__selectChannel("212"));
  s = await stripInfo();
  check("strip (idle): data-status='idle', no status/dot", s && !s.hasStatusEl && s.status === "idle", JSON.stringify(s));

  // Item 10: project channel 301 (with context_pct=61) -> strip shows ONLY context %, no status/model/logo, clicks /compact
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; window.__selectChannel("301"); });
  s = await stripInfo();
  check("strip (project channel with context.json): shows ONLY context % (61%), no status, logo or model",
    s && s.kind === "channel" && !s.hasStatusEl && s.model === null && s.logoProvider === null && s.ctxPct === "61%", JSON.stringify(s));
  await page.locator(".ap-strip .ap-ctx").click();
  await page.waitForTimeout(80);
  const chanInsert = await page.evaluate(() => window.__inserts[window.__inserts.length - 1]);
  check("project channel context click inserts '/compact'", chanInsert && chanInsert.text === "/compact", JSON.stringify(chanInsert));

  // Provider-only thread (no model/effort/account) still renders [logo] <provider>, and unknown provider renders fallback glyph + keeps provider text
  const edgeData = JSON.parse(FIXTURE_RAW);
  edgeData.conversations.push(
    {
      channel_id: "290", parent_channel_id: "1001", project: "edge", name: "provider-only",
      kind: "thread", provider: "claude", account: null, model: null, effort: null,
      session: "live", status: "idle", context_pct: 20,
    },
    {
      channel_id: "291", parent_channel_id: "1001", project: "edge", name: "unknown-provider",
      kind: "thread", provider: "deepseek", account: "ds-1", model: "deepseek-r1", effort: "high",
      session: "live", status: "working", context_pct: 40,
    }
  );
  await page.evaluate(raw => { window.__setFile(raw, 5500); window.plugin.tick(); window.__selectChannel("290"); }, JSON.stringify(edgeData));
  s = await stripInfo();
  check("strip (provider-only thread): shows [logo] claude rather than empty string",
    s && s.logoProvider === "claude" && s.logoWidth === 14 && s.logoDeltaY <= 2 &&
    s.model === "claude" && s.modelTitle === "claude" && s.modelAria === "claude", JSON.stringify(s));

  await page.evaluate(() => window.__selectChannel("291"));
  s = await stripInfo();
  check("strip (unknown provider): shows fallback glyph SVG and preserves provider name in pill text",
    s && s.logoProvider === "unknown" && s.logoWidth === 14 && s.logoShapes >= 2 && s.logoDeltaY <= 2 &&
    s.model === "deepseek · deepseek-r1 · high · ds-1" && s.modelTitle === "deepseek · deepseek-r1 · high · ds-1", JSON.stringify(s));
  await page.evaluate(raw => { window.__setFile(raw, 6000); window.plugin.tick(); }, FIXTURE_RAW);

  // Item 10: project channel 302 (no context.json) -> nothing shown
  await page.evaluate(() => window.__selectChannel("302"));
  check("strip (project channel without context.json): nothing shown", (await stripInfo()) === null);

  // Non-CCDM channel 999 -> nothing shown
  await page.evaluate(() => window.__selectChannel("999"));
  check("strip (non-CCDM channel): nothing shown", (await stripInfo()) === null);

  check("no page errors (stripAndCompactRules)", errors.length === 0, errors.join("; "));
  await context.close();

  // Clipboard fallback when box ignores insert
  const fb = await open(browser, {selected: "204", boxMode: "ignore"});
  await fb.page.locator(".ap-strip .ap-ctx").click();
  await fb.page.waitForTimeout(480);
  const fbRes = await fb.page.evaluate(() => ({clip: window.__clip.slice(), toasts: window.__toasts.slice()}));
  check("compact fallback copies working phrase to clipboard + toast when box ignores insert",
    fbRes.clip.includes("queue compact using tmux send keys") && fbRes.toasts.some(t => /clipboard/i.test(t.text)), JSON.stringify(fbRes));
  await fb.context.close();
}

async function stalePublicApiHiddenAndStop(browser) {
  // Generated at 2026-12-02T14:02:00Z in UTC timezone -> exact stale text with "14:02"!
  const staleData = JSON.parse(FIXTURE_RAW);
  staleData.generated_at = "2026-12-02T14:02:00Z";
  const {context, page, errors} = await open(browser, {
    fileContent: JSON.stringify(staleData),
    timezoneId: "UTC",
    now: Date.parse("2026-12-02T14:05:30Z"),
    store: {AgentsPanel: {state: {collapsed: false}}},
    selected: "204",
  });

  // Item 12: exact stale marker text
  const staleInfo = await page.evaluate(() => ({
    rootStale: document.querySelector(".ap-root").classList.contains("ap-stale"),
    banner: document.querySelector(".ap-banner").innerText.trim(),
    stripStale: document.querySelector(".ap-strip").classList.contains("ap-strip-stale"),
  }));
  const wantStale = "Status not updating since 14:02: the background job may be off (run install.sh)";
  check("stale marker text matches exact spec ('Status not updating since 14:02: the background job may be off (run install.sh)')",
    staleInfo.rootStale && staleInfo.banner === wantStale && staleInfo.stripStale, JSON.stringify(staleInfo));

  // Public surface window.__ccdmAgentState including choices and remindersOff
  const api = await page.evaluate(() => {
    const s = window.__ccdmAgentState;
    const got201 = s.get("201");
    const gotMiss = s.get("999999");
    const events = [];
    const unsub = s.subscribe(ev => events.push(ev.generatedAt));
    const next = JSON.parse(window.__AP.fileContent);
    next.generated_at = "2026-12-02T14:05:25Z";
    window.__setFile(JSON.stringify(next), 5000);
    window.plugin.tick();
    const afterSub = events.slice();
    unsub();
    next.generated_at = "2026-12-02T14:05:28Z";
    window.__setFile(JSON.stringify(next), 6000);
    window.plugin.tick();
    return {
      status201: got201 && got201.status,
      gotMiss,
      allLen: s.all().length,
      choicesProvs: s.choices && s.choices.providers.map(p => p.value),
      remindersOff: s.remindersOff,
      afterSub,
      afterUnsub: events.slice(),
    };
  });
  check("public surface: get, all, choices, remindersOff, subscribe, unsubscribe",
    api.status201 === "your-turn" && api.gotMiss === null && api.allLen === 14 &&
    JSON.stringify(api.choicesProvs) === JSON.stringify(["claude", "gemini", "codex"]) &&
    api.remindersOff === true && api.afterSub.length === 1 && api.afterUnsub.length === 1, JSON.stringify(api));

  // mtime gate
  const mtimeRes = await page.evaluate(() => {
    const s0 = window.__fsStats, r0 = window.__fsReads;
    window.plugin.tick();
    window.plugin.tick();
    return {stats: window.__fsStats - s0, reads: window.__fsReads - r0};
  });
  check("mtime gate: unchanged file runs statSync only (0 readFileSync)", mtimeRes.stats === 2 && mtimeRes.reads === 0, JSON.stringify(mtimeRes));

  // Hidden-window pause
  const hiddenRes = await page.evaluate(() => {
    window.__setHidden(true);
    const s0 = window.__fsStats, r0 = window.__fsReads;
    window.__setFile(window.__AP.fileContent, 9999);
    window.plugin.tick();
    window.plugin.tick();
    const during = {stats: window.__fsStats - s0, reads: window.__fsReads - r0};
    window.__setHidden(false);
    const after = {stats: window.__fsStats - s0, reads: window.__fsReads - r0};
    return {during, after};
  });
  check("hidden-window pause: 0 fs calls while hidden, immediate catch-up on visibilitychange",
    hiddenRes.during.stats === 0 && hiddenRes.during.reads === 0 && hiddenRes.after.stats >= 1 && hiddenRes.after.reads >= 1, JSON.stringify(hiddenRes));

  // Malformed JSON keeps last good data + plain-English error banner
  await page.evaluate(() => { window.__setFile("{broken", 12000); window.plugin.tick(); });
  const badInfo = await page.evaluate(() => ({
    banner: document.querySelector(".ap-banner").innerText,
    rows: document.querySelectorAll(".ap-row").length,
  }));
  check("malformed state.json keeps last good rows and shows plain-English damaged-file banner",
    /Agent status file is damaged, run install\.sh/i.test(badInfo.banner) && badInfo.rows > 0, JSON.stringify(badInfo));

  // Clean stop()
  await page.evaluate(() => window.plugin.stop());
  const leftover = await page.evaluate(() => ({
    nodes: document.querySelectorAll(".ap-root, .ap-strip, #bd-style-AgentsPanel").length,
    noApi: typeof window.__ccdmAgentState === "undefined",
    intervals: window.__activeIntervals.size,
    listeners: window.__listenerCount(),
  }));
  check("stop() removes root, strip, styles, window.__ccdmAgentState, timers, and all store listeners",
    leftover.nodes === 0 && leftover.noApi && leftover.intervals === 0 && leftover.listeners === 0, JSON.stringify(leftover));

  check("no page errors (stalePublicApiHiddenAndStop)", errors.length === 0, errors.join("; "));
  await context.close();

  // Missing state.json & empty state.json
  const miss = await open(browser, {fileContent: null, store: {AgentsPanel: {state: {collapsed: false}}}});
  const missText = await miss.page.locator(".ap-body").innerText();
  check("missing state.json shows plain-word waiting message with path", /Waiting for agent state/.test(missText) && /agents-panel\/state\.json/.test(missText), missText);
  await miss.context.close();

  const emptyJson = JSON.stringify({generated_at: FIXTURE.generated_at, reminders_off: true, conversations: [], counts: {}, choices: {}, errors: []});
  const emp = await open(browser, {fileContent: emptyJson, store: {AgentsPanel: {state: {collapsed: false}}}});
  const empText = await emp.page.locator(".ap-body").innerText();
  check("empty state shows plain-word empty messages in open groups",
    empText.includes("No stuck, unanswered or failed threads.") && empText.includes("No unread replies.") && empText.includes("No agents working right now."), empText);
  await emp.context.close();
}

async function coexistenceWithPinnedChannels(browser) {
  const pinsState = {
    version: 2,
    pins: [
      {id: "201", guildId: "100", type: 11, name: "stripe-webhook-retry", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "STRP"},
      {id: "202", guildId: "100", type: 11, name: "checkout-refactor", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "CHK", group: "g1"},
      {id: "204", guildId: "100", type: 11, name: "agents-panel", parentName: "workflow", guildName: "Acme Workspace", recipients: [], short: "AGT", group: "g1"},
      {id: "301", guildId: "100", type: 0, name: "billing-api", parentName: "", guildName: "Acme Workspace", recipients: [], short: "BILL"},
    ],
    groups: [{id: "g1", name: "Work", color: "#3fcf8e", collapsed: false}],
  };

  const {context, page, errors} = await open(browser, {
    viewport: {width: 1480, height: 900},
    withPins: true,
    bootPinsFirst: true,
    selected: "204",
    otherOrbs: true,
    store: {PinnedChannels: {state: pinsState}, AgentsPanel: {state: {collapsed: false, right: 24, y: 92}}},
    wait: 350,
  });

  const measureHeader = () => page.evaluate(() => {
    const r = sel => { const n = document.querySelector(sel); if (!n) return null; const b = n.getBoundingClientRect(); return {x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height)}; };
    const titles = [...document.querySelectorAll(".children_yb2 .titleWrapper_yb2")].map(n => { const b = n.getBoundingClientRect(); return {x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height)}; });
    const titleRight = Math.max(...titles.map(t => t.x + t.width));
    return {titleRight, strip: r(".ap-strip"), pins: r(".pc-row.pc-on"), toolbar: r(".toolbar_yb2")};
  });

  let m = await measureHeader();
  check("coexistence (pins first): strip and PinnedChannels both visible with zero overlap",
    m.strip && m.pins && m.strip.x >= m.titleRight && !overlap(m.strip, m.pins) && !overlap(m.pins, m.toolbar), JSON.stringify(m));

  await page.setViewportSize({width: 1120, height: 820});
  await page.waitForTimeout(280);
  const mNarrow = await measureHeader();
  check("coexistence (narrow 1120px viewport): zero overlap",
    mNarrow.strip && (!mNarrow.pins || (!overlap(mNarrow.strip, mNarrow.pins) && !overlap(mNarrow.pins, mNarrow.toolbar))), JSON.stringify(mNarrow));

  await page.setViewportSize({width: 1480, height: 900});
  await page.evaluate(() => window.__selectChannel("999"));
  await page.waitForTimeout(260);
  const mNon = await measureHeader();
  check("coexistence: non-CCDM channel removes strip while PinnedChannels remains", mNon.strip === null && mNon.pins && mNon.pins.width > 40, JSON.stringify(mNon));

  await page.evaluate(() => window.__selectChannel("201"));
  await page.waitForTimeout(260);
  const mBack = await measureHeader();
  check("coexistence: switching back to thread 201 re-mounts strip with zero overlap",
    mBack.strip && mBack.pins && !overlap(mBack.strip, mBack.pins) && !overlap(mBack.pins, mBack.toolbar), JSON.stringify(mBack));

  check("no page errors (coexistence)", errors.length === 0, errors.join("; "));
  await context.close();

  const b = await open(browser, {
    viewport: {width: 1480, height: 900},
    withPins: true,
    bootPinsAfter: true,
    selected: "204",
    store: {PinnedChannels: {state: pinsState}, AgentsPanel: {state: {collapsed: true}}},
    wait: 350,
  });
  const mB = await b.page.evaluate(() => {
    const r = sel => { const n = document.querySelector(sel); if (!n) return null; const x = n.getBoundingClientRect(); return {x: Math.round(x.left), y: Math.round(x.top), width: Math.round(x.width), height: Math.round(x.height)}; };
    return {strip: r(".ap-strip"), pins: r(".pc-row.pc-on"), toolbar: r(".toolbar_yb2")};
  });
  check("coexistence (AgentsPanel first, then PinnedChannels): zero overlap",
    mB.strip && mB.pins && !overlap(mB.strip, mB.pins) && !overlap(mB.pins, mB.toolbar) && b.errors.length === 0, JSON.stringify(mB));
  await b.context.close();
}

async function statusDotsAndPinsPanes(browser) {
  const pinsState = {
    version: 2,
    pins: [
      {id: "201", guildId: "100", type: 11, name: "stripe-webhook-retry", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "STRP"},
      {id: "204", guildId: "100", type: 11, name: "agents-panel", parentName: "workflow", guildName: "Acme Workspace", recipients: [], short: "AGT"},
      {id: "206", guildId: "100", type: 11, name: "terraform-prod-plan", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "TF"},
      {id: "999", guildId: "100", type: 0, name: "general", parentName: "", guildName: "Acme Workspace", recipients: [], short: "GEN"},
    ],
    groups: [],
  };

  const {context, page, errors} = await open(browser, {
    viewport: {width: 1480, height: 900},
    withPins: true,
    bootPinsFirst: true,
    pane: true,
    selected: "204",
    store: {PinnedChannels: {state: pinsState}, AgentsPanel: {state: {collapsed: false, right: 24, y: 92}}},
    wait: 350,
  });

  const beforeOf = id => page.evaluate(cid => {
    const el = document.querySelector('[data-list-item-id="channels___' + cid + '"] [class*="name_"]');
    if (!el) return null;
    const cs = getComputedStyle(el, "::before");
    const af = getComputedStyle(el, "::after");
    return {
      content: cs.content,
      bg: cs.backgroundColor,
      radius: cs.borderRadius,
      shadow: cs.boxShadow,
      opacity: cs.opacity,
      anim: cs.animationName,
      afterContent: af.content,
      afterColor: af.color,
    };
  }, id);

  check("W2: generated <style id='ccdm-dots'> mounted in <head>", await page.evaluate(() => !!document.getElementById("ccdm-dots")));

  // Check every status dot's colour, shape, opacity, animation, and working minute tag
  const d204 = await beforeOf("204");
  check("W2 dot (working 204): pulsing blue circle, opacity 1, animation ccdm-pulse",
    d204 && d204.content === '""' && d204.bg === "rgb(88, 166, 255)" && d204.radius === "50%" && d204.opacity === "1" && d204.anim === "ccdm-pulse",
    JSON.stringify(d204));
  check("W2 dot (working 204): ::after shows '12m' elapsed badge",
    d204 && d204.afterContent === '"12m"', JSON.stringify(d204));

  const d201 = await beforeOf("201");
  check("W2 dot (new reply 201): solid green circle, no pulse",
    d201 && d201.content === '""' && d201.bg === "rgb(63, 207, 142)" && d201.radius === "50%" && d201.anim === "none", JSON.stringify(d201));

  const d203 = await beforeOf("203");
  check("W2 dot (your turn read 203): hollow green circle (transparent bg + green inset shadow) on dimmed read row, opacity 1",
    d203 && d203.content === '""' && d203.bg === "rgba(0, 0, 0, 0)" && d203.radius === "50%" && d203.shadow.includes("63, 207, 142") && d203.opacity === "1",
    JSON.stringify(d203));

  const d206 = await beforeOf("206");
  const d208 = await beforeOf("208");
  const d209 = await beforeOf("209");
  check("W2 dot (failed 206, stuck 208, unanswered 209): red rounded square (2px radius, distinct shape from circle)",
    [d206, d208, d209].every(d => d && d.content === '""' && d.bg === "rgb(242, 86, 92)" && d.radius === "2px"),
    JSON.stringify({d206, d208, d209}));

  const d210 = await beforeOf("210");
  check("W2 dot (paused 210): amber hollow square (2px radius)",
    d210 && d210.content === '""' && d210.bg === "rgba(0, 0, 0, 0)" && d210.radius === "2px" && d210.shadow.includes("243, 178, 62"),
    JSON.stringify(d210));

  const d212 = await beforeOf("212");
  check("W2 dot (no-session / idle 212): grey ring (transparent bg + grey inset shadow)",
    d212 && d212.content === '""' && d212.bg === "rgba(0, 0, 0, 0)" && d212.radius === "50%" && d212.shadow.includes("138, 149, 163"),
    JSON.stringify(d212));

  const d999 = await beforeOf("999");
  check("W2 dot (non-CCDM #general 999): no dot drawn", d999 && d999.content === "none", JSON.stringify(d999));

  // Virtualization resilience: remove row 204 and re-insert brand-new element -> dot & '12m' apply via CSS with zero JS calls!
  const writesBeforeVirt = await page.evaluate(() => window.plugin.dotsWrites);
  await page.evaluate(() => {
    const old = document.querySelector('[data-list-item-id="channels___204"]');
    const parent = old.parentElement;
    old.remove();
    const fresh = document.createElement("div");
    fresh.className = "ch-item thread";
    fresh.setAttribute("data-list-item-id", "channels___204");
    const span = document.createElement("span");
    span.className = "name_c1";
    span.textContent = "agents-panel";
    fresh.appendChild(span);
    parent.appendChild(fresh);
  });
  const d204Re = await beforeOf("204");
  const writesAfterVirt = await page.evaluate(() => window.plugin.dotsWrites);
  check("W2 virtualization: removing and re-adding a row keeps dot & '12m' with 0 JS style rewrites",
    d204Re && d204Re.bg === "rgb(88, 166, 255)" && d204Re.afterContent === '"12m"' && writesAfterVirt === writesBeforeVirt,
    JSON.stringify({d204Re, writesBeforeVirt, writesAfterVirt}));

  // Parent channel loudest dot (W3b Finding 12): hidden while child threads are visible in sidebar; shown when collapsed/absent!
  const p1001Vis = await beforeOf("1001");
  const p1002Vis = await beforeOf("1002");
  check("W2/W3b F12: parent channels 1001 & 1002 show NO dot while their thread rows are visible in the sidebar",
    p1001Vis && p1001Vis.content === "none" && p1002Vis && p1002Vis.content === "none", JSON.stringify({p1001Vis, p1002Vis}));

  // Collapse (remove) thread rows from sidebar and run self-check -> parent channels now show loudest child dot!
  await page.evaluate(() => {
    window.__savedThreads = [...document.querySelectorAll("#chanlist .ch-item.thread")];
    for (const n of window.__savedThreads) n.remove();
    window.plugin.runSelfCheck(Date.now());
  });
  const p1001 = await beforeOf("1001");
  const p1002 = await beforeOf("1002");
  check("W2 parent channel 1001 shows loudest child dot (red problem) when threads are collapsed", p1001 && p1001.bg === "rgb(242, 86, 92)" && p1001.radius === "2px", JSON.stringify(p1001));
  check("W2 parent channel 1002 shows loudest child dot (red problem when 207 unanswered) when threads are collapsed", p1002 && p1002.bg === "rgb(242, 86, 92)" && p1002.afterContent === "none", JSON.stringify(p1002));

  // Resolve 207 (remove it) -> parent channel 1002 downgrades to pulsing blue 'working' (no '12m' on parent)
  const no207 = JSON.parse(FIXTURE_RAW);
  no207.conversations = no207.conversations.filter(c => c.channel_id !== "207");
  await page.evaluate(raw => { window.__setFile(raw, 2100); window.plugin.tick(); }, JSON.stringify(no207));
  const p1002Work = await beforeOf("1002");
  check("W2 parent channel 1002 switches to pulsing blue when working is loudest (no '12m' on parent)",
    p1002Work && p1002Work.bg === "rgb(88, 166, 255)" && p1002Work.anim === "ccdm-pulse" && p1002Work.afterContent === "none", JSON.stringify(p1002Work));

  // Restore thread rows into sidebar for subsequent checks
  await page.evaluate(() => {
    const list = document.getElementById("chanlist");
    for (const n of window.__savedThreads || []) list.appendChild(n);
    window.plugin.runSelfCheck(Date.now());
  });

  // ReadStateStore live change flips 201 dot from solid green -> hollow green
  await page.evaluate(() => window.__setUnread("201", false));
  await page.waitForTimeout(160);
  const d201Read = await beforeOf("201");
  check("W2 ReadStateStore read event flips 201 dot from solid green to hollow green",
    d201Read && d201Read.bg === "rgba(0, 0, 0, 0)" && d201Read.shadow.includes("63, 207, 142"), JSON.stringify(d201Read));
  await page.evaluate(() => window.__setUnread("201", true));
  await page.waitForTimeout(160);

  // Pin chip dots (real PinnedChannels): bottom-right ::after without colliding with .pc-mark
  const pinDots = await page.evaluate(() => {
    const read = id => {
      const n = document.querySelector('.pc-bubble[data-pc-id="' + id + '"]');
      if (!n) return null;
      const cs = getComputedStyle(n, "::after");
      return {content: cs.content, bg: cs.backgroundColor, radius: cs.borderRadius, bottom: cs.bottom, right: cs.right, anim: cs.animationName};
    };
    return {p204: read("204"), p201: read("201"), p206: read("206"), p999: read("999")};
  });
  check("W2 pin chips: 204 pulsing blue, 201 solid green, 206 red square at bottom-right; non-CCDM 999 has no dot",
    pinDots.p204 && pinDots.p204.bg === "rgb(88, 166, 255)" && pinDots.p204.anim === "ccdm-pulse" && pinDots.p204.bottom === "-2px" &&
    pinDots.p201 && pinDots.p201.bg === "rgb(63, 207, 142)" &&
    pinDots.p206 && pinDots.p206.bg === "rgb(242, 86, 92)" && pinDots.p206.radius === "2px" &&
    pinDots.p999 && pinDots.p999.content === "none",
    JSON.stringify(pinDots));

  // Side-pane header dot: [data-cp-id="206"] .cp-head .cp-title::before draws red square; .cp-body .title_inner has NO dot
  const paneDots = await page.evaluate(() => {
    const head = document.querySelector('[data-cp-id="206"] .cp-head .cp-title');
    const body = document.querySelector('[data-cp-id="206"] .cp-body .title_inner');
    const hs = getComputedStyle(head, "::before");
    const bs = getComputedStyle(body, "::before");
    return {head: {content: hs.content, bg: hs.backgroundColor, radius: hs.borderRadius}, body: bs.content};
  });
  check("W2 pane header: 206 title gets red square dot; .cp-body title inside chat gets no accidental dot",
    paneDots.head.content === '""' && paneDots.head.bg === "rgb(242, 86, 92)" && paneDots.head.radius === "2px" && paneDots.body === "none",
    JSON.stringify(paneDots));

  // Style rewrite count: unchanged ticks do 0 rewrites; +60s updates "12m" -> "13m" in 1 write; hidden does 0 writes
  const w0 = await page.evaluate(() => window.plugin.dotsWrites);
  await page.evaluate(() => { window.plugin.tick(); window.plugin.tick(); window.plugin.updateDotsStyle(); });
  const w1 = await page.evaluate(() => window.plugin.dotsWrites);
  check("W2 style hygiene: unchanged state & minute causes 0 rewrites to <style id='ccdm-dots'>", w1 === w0, JSON.stringify({w0, w1}));

  await page.evaluate(ts => { window.__setNow(ts); window.plugin.tick(); }, NOW + 60000);
  const afterMin = await page.evaluate(() => ({
    writes: window.plugin.dotsWrites,
    tag: getComputedStyle(document.querySelector('[data-list-item-id="channels___204"] [class*="name_"]'), "::after").content,
  }));
  check("W2 minute tick: +60 s rewrites <style id='ccdm-dots'> once and updates '12m' -> '13m'",
    afterMin.writes === w1 + 1 && afterMin.tag === '"13m"', JSON.stringify({w1, afterMin}));

  // Hidden window: advancing another 60 s and calling updateDotsStyle writes 0 times while hidden
  await page.evaluate(ts => { window.__setHidden(true); window.__setNow(ts); window.plugin.updateDotsStyle(); }, NOW + 120000);
  const wHidden = await page.evaluate(() => window.plugin.dotsWrites);
  check("W2 hidden window: 0 writes to <style id='ccdm-dots'> while document.hidden is true", wHidden === afterMin.writes, JSON.stringify({wHidden, expected: afterMin.writes}));
  await page.evaluate(() => window.__setHidden(false));
  const wBack = await page.evaluate(() => ({
    writes: window.plugin.dotsWrites,
    tag: getComputedStyle(document.querySelector('[data-list-item-id="channels___204"] [class*="name_"]'), "::after").content,
  }));
  check("W2 back from hidden: style catches up to '14m'", wBack.writes === wHidden + 1 && wBack.tag === '"14m"', JSON.stringify(wBack));

  check("no page errors (statusDotsAndPinsPanes)", errors.length === 0, errors.join("; "));
  await context.close();

  // Reduced motion disables pulse animation on working dot
  const rm = await open(browser, {reduced: true, selected: "204"});
  const rmAnim = await rm.page.evaluate(() => getComputedStyle(document.querySelector('[data-list-item-id="channels___204"] [class*="name_"]'), "::before").animationName);
  check("W2 reduced motion: working dot pulse animation is disabled ('none')", rmAnim === "none", rmAnim);
  await rm.context.close();
}

async function sidebarHoverCard(browser) {
  const {context, page, errors} = await open(browser, {selected: "204"});

  // Hover thread 201 in sidebar <nav>
  const r201 = await rect(page, '[data-list-item-id="channels___201"]');
  await page.mouse.move(r201.x + 40, r201.y + 14);
  await page.waitForTimeout(80);
  const card201 = await page.evaluate(() => {
    const c = document.querySelector(".ap-nav-card");
    if (!c) return null;
    const cs = getComputedStyle(c);
    return {on: c.classList.contains("ap-on"), pe: cs.pointerEvents, text: c.innerText.replace(/\s+/g, " ")};
  });
  check("W2 sidebar hover card on thread 201: visible, pointer-events: none, shows status, model & context %",
    card201 && card201.on && card201.pe === "none" && card201.text.includes("stripe-webhook-retry") && card201.text.includes("Your turn 2h 10m") && card201.text.includes("Context 74%"),
    JSON.stringify(card201));

  // Hover parent channel 1001 -> shows child thread summary
  const r1001 = await rect(page, '[data-list-item-id="channels___1001"]');
  await page.mouse.move(r1001.x + 40, r1001.y + 14);
  await page.waitForTimeout(80);
  const card1001 = await page.evaluate(() => {
    const c = document.querySelector(".ap-nav-card");
    return c && c.classList.contains("ap-on") ? c.innerText.replace(/\s+/g, " ") : null;
  });
  check("W2 sidebar hover card on parent channel 1001 shows child thread summary",
    card1001 && /threads\)/.test(card1001) && /problems/.test(card1001), JSON.stringify(card1001));

  // Hover non-CCDM #general 999 -> card hides
  const r999 = await rect(page, '[data-list-item-id="channels___999"]');
  await page.mouse.move(r999.x + 40, r999.y + 14);
  await page.waitForTimeout(80);
  const card999 = await page.evaluate(() => document.querySelector(".ap-nav-card").classList.contains("ap-on"));
  check("W2 sidebar hover card hides on non-CCDM channel #general", card999 === false);

  check("no page errors (sidebarHoverCard)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function finishedAlertsAndSelfCheck(browser) {
  const {context, page, errors} = await open(browser, {selected: "204", store: {AgentsPanel: {state: {collapsed: true, showAlerts: true}}}});

  // 1. Startup emits 0 alert toasts
  check("W2 alerts: 0 toasts on initial load", (await page.locator(".ap-toast").count()) === 0);

  // 2. Open-channel exception: 204 finishes while 204 is currently open -> 0 toasts!
  const step1 = JSON.parse(FIXTURE_RAW);
  step1.conversations.find(c => c.channel_id === "204").status = "your-turn";
  await page.evaluate(raw => { window.__setFile(raw, 2000); window.plugin.tick(); }, JSON.stringify(step1));
  check("W2 alerts (open-channel exception): 204 finishing while open shows 0 toasts", (await page.locator(".ap-toast").count()) === 0);

  // 3. Single transition on a DIFFERENT thread (205 working -> your-turn while viewing 204) -> clickable toast jumps to 205!
  const step2 = JSON.parse(JSON.stringify(step1));
  step2.conversations.find(c => c.channel_id === "205").status = "your-turn";
  await page.evaluate(raw => { window.__setFile(raw, 3000); window.plugin.tick(); }, JSON.stringify(step2));
  const toastSingle = await page.evaluate(() => {
    const t = document.querySelector(".ap-toast");
    return t ? {text: t.querySelector(".ap-toast-text").textContent, cls: t.className} : null;
  });
  check("W2 alerts (single finish): shows 'vector-backfill finished: your turn'",
    toastSingle && toastSingle.text === "vector-backfill finished: your turn", JSON.stringify(toastSingle));
  await page.locator(".ap-toast-btn").click();
  const navAfterToast = await page.evaluate(() => ({nav: window.__nav.slice(), remaining: document.querySelectorAll(".ap-toast").length}));
  check("W2 alerts: clicking toast jumps to thread 205 ('/channels/100/205') and dismisses toast",
    navAfterToast.nav[0] === "/channels/100/205" && navAfterToast.remaining === 0, JSON.stringify(navAfterToast));

  // 4. Burst: two threads go back to working, then both finish in one update (1 finished, 1 failed) while viewing 201 -> ONE summary toast!
  await page.evaluate(() => window.__selectChannel("201"));
  const stepWork = JSON.parse(FIXTURE_RAW);
  await page.evaluate(raw => { window.__setFile(raw, 4000); window.plugin.tick(); }, JSON.stringify(stepWork));
  const stepBurst = JSON.parse(FIXTURE_RAW);
  stepBurst.conversations.find(c => c.channel_id === "204").status = "your-turn";
  stepBurst.conversations.find(c => c.channel_id === "205").status = "failed";
  await page.evaluate(raw => { window.__setFile(raw, 5000); window.plugin.tick(); }, JSON.stringify(stepBurst));
  const burstInfo = await page.evaluate(() => ({
    count: document.querySelectorAll(".ap-toast").length,
    text: document.querySelector(".ap-toast-text") ? document.querySelector(".ap-toast-text").textContent : null,
  }));
  check("W2 alerts (burst): multiple transitions in one update produce ONE summary toast ('1 finished, 1 failed')",
    burstInfo.count === 1 && burstInfo.text === "1 finished, 1 failed", JSON.stringify(burstInfo));
  await page.locator(".ap-toast-btn").click();
  check("W2 alerts (burst): clicking summary toast expands the Agents panel",
    await page.evaluate(() => !document.querySelector(".ap-root").classList.contains("ap-collapsed")));

  // 5. Hidden window -> 0 toasts while hidden; on return -> ONE "While you were away: ..." summary toast!
  await page.evaluate(raw => { window.__setFile(raw, 6000); window.plugin.tick(); }, FIXTURE_RAW);
  await page.evaluate(() => window.__setHidden(true));
  const stepAway = JSON.parse(FIXTURE_RAW);
  stepAway.conversations.find(c => c.channel_id === "204").status = "your-turn";
  stepAway.conversations.find(c => c.channel_id === "205").status = "failed";
  stepAway.conversations.find(c => c.channel_id === "208").status = "your-turn"; // stuck -> your-turn
  await page.evaluate(raw => { window.__setFile(raw, 7000); window.plugin.load(false); }, JSON.stringify(stepAway));
  const hiddenToastCount = await page.locator(".ap-toast").count();
  check("W2 alerts (hidden): 0 toasts shown while document.hidden is true", hiddenToastCount === 0, hiddenToastCount);

  await page.evaluate(() => window.__setHidden(false));
  await page.waitForTimeout(80);
  const awayToast = await page.evaluate(() => ({
    count: document.querySelectorAll(".ap-toast").length,
    text: document.querySelector(".ap-toast-text") ? document.querySelector(".ap-toast-text").textContent : null,
  }));
  check("W2 alerts (back from hidden): ONE summary toast 'While you were away: 2 finished, 1 failed'",
    awayToast.count === 1 && awayToast.text === "While you were away: 2 finished, 1 failed", JSON.stringify(awayToast));
  await page.locator(".ap-toast-x").click();

  // 6. Alerts switch in panel footer: turning off persists and suppresses future toasts
  await page.locator('[data-act="toggle-alerts"]').click();
  const alertsSavedOff = await page.evaluate(() => window.__store.AgentsPanel.state.showAlerts === false);
  await page.evaluate(raw => { window.__setFile(raw, 8000); window.plugin.tick(); }, FIXTURE_RAW);
  await page.evaluate(raw => { window.__setFile(raw, 9000); window.plugin.tick(); }, JSON.stringify(stepBurst));
  check("W2 alerts switch off: persists in BdApi.Data and suppresses toasts", alertsSavedOff && (await page.locator(".ap-toast").count()) === 0);

  // 7. Once-a-minute self-check: removing all data-list-item-id rows + advancing 60 s triggers footer warning; restoring clears it
  check("W2 self-check: no warning while sidebar rows match", (await page.locator(".ap-dots-warn").count()) === 0);
  await page.evaluate(ts => {
    document.querySelectorAll('[data-list-item-id^="channels___"]').forEach(n => n.setAttribute("data-list-item-id", "renamed"));
    window.__setNow(ts);
    window.plugin.tick();
  }, NOW + 70000);
  const warnText = await page.evaluate(() => document.querySelector(".ap-dots-warn") ? document.querySelector(".ap-dots-warn").textContent : null);
  check("W2 self-check: shows 'Dots: Discord's channel list changed, dots are off' in footer when 0 rows match",
    warnText === "Dots: Discord's channel list changed, dots are off", JSON.stringify(warnText));

  // Restore one matching row and advance another 60 s -> warning clears
  await page.evaluate(ts => {
    document.querySelector(".ch-item.thread").setAttribute("data-list-item-id", "channels___201");
    window.__setNow(ts);
    window.plugin.tick();
  }, NOW + 140000);
  check("W2 self-check: warning clears automatically when matching rows return", (await page.locator(".ap-dots-warn").count()) === 0);

  // 8. Clean stop() removes <style id="ccdm-dots">, hover card, toast box, and listeners
  await page.evaluate(() => window.plugin.stop());
  const cleaned = await page.evaluate(() => ({
    dotsBase: !!document.getElementById("ccdm-dots-base"),
    dotsStyle: !!document.getElementById("ccdm-dots"),
    navCard: !!document.querySelector(".ap-nav-card"),
    toasts: !!document.querySelector(".ap-toasts"),
    listeners: window.__listenerCount(),
    intervals: window.__activeIntervals.size,
  }));
  check("W2 stop() removes <style id='ccdm-dots-base'>, <style id='ccdm-dots'>, hover card, toast container, listeners, and timers",
    !cleaned.dotsBase && !cleaned.dotsStyle && !cleaned.navCard && !cleaned.toasts && cleaned.listeners === 0 && cleaned.intervals === 0, JSON.stringify(cleaned));

  check("no page errors (finishedAlertsAndSelfCheck)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function reviewFindingsW2b(browser) {
  // ---- Finding 1: failed rows > 3 days move to Older & badge returns to 0; stop_reason=operator is NEVER a problem ----
  {
    const f1 = JSON.parse(FIXTURE_RAW);
    f1.conversations = [
      // Failed 11 days ago (real-data scenario) -> Older, NOT badge, NOT red dot
      {
        channel_id: "206", parent_channel_id: "1001", project: "infra", name: "old-failed", kind: "thread",
        provider: "claude", account: "work-max", model: "claude-opus-4-5", effort: "high",
        session: "stopped", status: "failed",
        waiting_since: "2026-11-21T09:10:00Z", working_since: "2026-11-21T09:05:00Z",
        turn_end_seen: "2026-11-21T09:10:00Z", activity_mtime: "2026-11-21T09:10:00Z",
        last_owner_activity_at: "2026-11-21T09:05:00Z", context_pct: 50, queue_position: null,
        stop_reason: "crashed", whose_turn: "owner",
      },
      // Failed 5 min ago BUT stop_reason = "operator" -> Older, NOT badge, NOT red dot
      {
        channel_id: "208", parent_channel_id: "1001", project: "docs", name: "stopped-by-owner", kind: "thread",
        provider: "claude", account: "work-max", model: "claude-opus-4-5", effort: "high",
        session: "stopped", status: "failed",
        waiting_since: "2026-12-02T09:55:00Z", working_since: "2026-12-02T09:50:00Z",
        turn_end_seen: "2026-12-02T09:55:00Z", activity_mtime: "2026-12-02T09:55:00Z",
        last_owner_activity_at: "2026-12-02T09:50:00Z", context_pct: 40, queue_position: null,
        stop_reason: "operator", whose_turn: "owner",
      },
      // Working thread that will transition to failed with stop_reason = "operator" -> 0 failure toasts!
      {
        channel_id: "205", parent_channel_id: "1002", project: "search-idx", name: "vector-backfill", kind: "thread",
        provider: "gemini", account: "gcp-1", model: "gemini-2.5-pro", effort: "medium",
        session: "live", status: "working",
        waiting_since: "2026-12-02T09:30:00Z", working_since: "2026-12-02T09:59:50Z",
        turn_end_seen: "2026-12-02T09:30:00Z", activity_mtime: "2026-12-02T09:59:50Z",
        last_owner_activity_at: "2026-12-02T09:59:50Z", context_pct: 63, queue_position: null,
        stop_reason: null, whose_turn: "agent",
      },
    ];
    const {context, page, errors} = await open(browser, {
      fileContent: JSON.stringify(f1),
      selected: "208",
      store: {AgentsPanel: {state: {collapsed: true}}},
    });

    const orbInfo = await page.evaluate(() => ({
      badge: document.querySelector(".ap-orb-badge"),
      ring: document.querySelector(".ap-orb").className,
      d206: getComputedStyle(document.querySelector('[data-list-item-id="channels___206"] [class*="name_"]'), "::before").backgroundColor,
      d208: getComputedStyle(document.querySelector('[data-list-item-id="channels___208"] [class*="name_"]'), "::before").backgroundColor,
      d1001: getComputedStyle(document.querySelector('[data-list-item-id="channels___1001"] [class*="name_"]'), "::before").backgroundColor,
      stripHasStatus: !!document.querySelector(".ap-strip-st, .ap-strip-dot, .ap-strip-word"),
      stripModelTip: document.querySelector(".ap-strip-model") ? document.querySelector(".ap-strip-model").title : null,
    }));
    check("W2b F1: old (>3d) failed 206 & operator-stopped 208 do not trigger badge (badge hidden, orb is blue for working 205)",
      !orbInfo.badge && orbInfo.ring.includes("ap-orb-blue"), JSON.stringify(orbInfo));
    check("W2b F1: old failed 206, operator-stopped 208, and parent 1001 do NOT get red problem dots",
      orbInfo.d206 === "rgba(0, 0, 0, 0)" && orbInfo.d208 === "rgba(0, 0, 0, 0)" && orbInfo.d1001 === "rgba(0, 0, 0, 0)", JSON.stringify(orbInfo));
    check("W2b F1: operator-stopped 208 strip omits status/dot and keeps stop reason in model tooltip",
      !orbInfo.stripHasStatus && orbInfo.stripModelTip && orbInfo.stripModelTip.includes("Stopped by you"), JSON.stringify(orbInfo));

    // Expand panel -> Problems = 0, Older = 2 (both 206 and 208)
    await page.locator('[data-act="collapse"]').click();
    const counts = await page.evaluate(() => ({
      problems: document.querySelector('.ap-section[data-fold="problems"] .ap-count').textContent,
      older: document.querySelector('.ap-section[data-fold="older"] .ap-count').textContent,
    }));
    check("W2b F1: Problems count is 0 and Older count is 2 (both >3d failed and operator-stopped)",
      counts.problems === "0" && counts.older === "2", JSON.stringify(counts));

    // Transition working 205 -> failed with stop_reason = "operator" -> 0 failure alert toasts!
    const f1Next = JSON.parse(JSON.stringify(f1));
    f1Next.conversations[2].status = "failed";
    f1Next.conversations[2].session = "stopped";
    f1Next.conversations[2].stop_reason = "operator";
    await page.evaluate(raw => { window.__setFile(raw, 2000); window.plugin.tick(); }, JSON.stringify(f1Next));
    check("W2b F1: working -> failed (stop_reason=operator) emits 0 alert toasts and keeps Problems at 0",
      (await page.locator(".ap-toast").count()) === 0 &&
      (await page.evaluate(() => document.querySelector('.ap-section[data-fold="problems"] .ap-count').textContent === "0")));

    // Finding 11: working strip has 0 DOM rebuilds across 15 s & 30 s ticks, and clicking strip model text doesn't reach Discord header
    await page.evaluate(raw => { window.__setFile(raw, 3000); window.plugin.tick(); window.__selectChannel("205"); }, JSON.stringify(f1));
    const w0 = await page.evaluate(() => ({
      model: document.querySelector(".ap-strip-model").textContent,
      writes: window.plugin.stripWrites,
    }));
    await page.evaluate(ts => { window.__setNow(ts); window.plugin.tick(); }, NOW + 15000);
    await page.evaluate(ts => { window.__setNow(ts); window.plugin.tick(); }, NOW + 30000);
    const w1 = await page.evaluate(() => ({
      model: document.querySelector(".ap-strip-model").textContent,
      writes: window.plugin.stripWrites,
    }));
    check("W2b F11: working strip keeps full model label with 0 DOM rebuilds across 30 s",
      w0.model && w1.model === w0.model && w1.writes === w0.writes, JSON.stringify({w0, w1}));

    await page.locator(".ap-strip-model").click();
    const hdrClicks = await page.evaluate(() => window.__headerClicks);
    check("W2b F11: clicking strip model text does not reach Discord's header (0 header clicks)", hdrClicks === 0, hdrClicks);

    check("no page errors (W2b F1/F11)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // ---- Finding 2 (STALE_MS = 150 s), Finding 3 (draft guard), Finding 4 (snooze -> stuck), Finding 12 (layers/modals), Finding 13 (0 wasted renders) ----
  {
    const {context, page, errors} = await open(browser, {
      selected: "201",
      store: {AgentsPanel: {state: {collapsed: true}}},
    });

    // Finding 2: 90 s after generated_at is NOT stale; 160 s after generated_at IS stale
    const staleCheck = await page.evaluate(base => {
      window.__setNow(base + 90000);
      window.plugin.tick();
      const at90 = document.querySelector(".ap-root").classList.contains("ap-stale");
      window.__setNow(base + 160000);
      window.plugin.tick();
      const at160 = document.querySelector(".ap-root").classList.contains("ap-stale");
      window.__setNow(base + 8000);
      window.plugin.tick();
      return {at90, at160};
    }, Date.parse(FIXTURE.generated_at));
    check("W2b F2: STALE_MS=150s -> 90 s old is fresh (no false warning), 160 s old is stale",
      staleCheck.at90 === false && staleCheck.at160 === true, JSON.stringify(staleCheck));

    // Finding 13: 0 wasted panel re-renders across 15 s / 30 s / 45 s ticks while collapsed AND while expanded
    const r0 = await page.evaluate(() => window.plugin.panelRenders);
    await page.evaluate(base => {
      for (const dt of [15000, 30000, 45000]) { window.__setNow(base + dt); window.plugin.tick(); }
    }, Date.parse(FIXTURE.generated_at));
    const rCollapsed = await page.evaluate(() => window.plugin.panelRenders);
    check("W2b F13: 0 panel re-renders over 45 s of unchanged ticks while collapsed", rCollapsed === r0, JSON.stringify({r0, rCollapsed}));

    await page.locator('[data-act="collapse"]').click();
    const rExp0 = await page.evaluate(() => window.plugin.panelRenders);
    await page.evaluate(base => {
      for (const dt of [15000, 30000, 45000]) { window.__setNow(base + dt); window.plugin.tick(); }
    }, Date.parse(FIXTURE.generated_at));
    const rExp1 = await page.evaluate(() => window.plugin.panelRenders);
    check("W2b F13: 0 panel re-renders over 45 s of unchanged ticks while expanded", rExp1 === rExp0, JSON.stringify({rExp0, rExp1}));

    // Finding 3: clicking compact with a draft already in the message box does NOT insert and does NOT touch clipboard
    await page.evaluate(() => {
      const box = document.getElementById("main-box");
      box.textContent = "fix the checkout bug";
      window.__inserts.length = 0;
      window.__clip.length = 0;
      window.__toasts.length = 0;
    });
    await page.locator(".ap-strip .ap-ctx").click();
    await page.waitForTimeout(300);
    const draftRes = await page.evaluate(() => ({
      box: document.getElementById("main-box").innerText.trim(),
      inserts: window.__inserts.slice(),
      clip: window.__clip.slice(),
      toasts: window.__toasts.slice(),
    }));
    check("W2b F3: compact click with existing draft leaves box & clipboard untouched and shows warning toast",
      draftRes.box === "fix the checkout bug" && draftRes.inserts.length === 0 && draftRes.clip.length === 0 &&
      draftRes.toasts.some(t => /draft/i.test(t.text) && t.type === "warning"), JSON.stringify(draftRes));

    // Finding 4: snooze 'your-turn' thread 201, then turn it 'stuck' WITHOUT changing turn_end_seen -> reappears in Problems!
    await page.locator('.ap-row[data-channel-id="201"] .ap-row-hide').click();
    check("W2b F4: 201 hidden after snooze", await page.evaluate(() => !document.querySelector('.ap-row[data-channel-id="201"]')));
    const turnsStuck = JSON.parse(FIXTURE_RAW);
    const t201 = turnsStuck.conversations.find(c => c.channel_id === "201");
    t201.status = "stuck"; // turn_end_seen intentionally UNCHANGED!
    t201.whose_turn = "agent";
    await page.evaluate(raw => { window.__setFile(raw, 4000); window.plugin.tick(); }, JSON.stringify(turnsStuck));
    const backInProblems = await page.evaluate(() => {
      const r = document.querySelector('.ap-row[data-channel-id="201"]');
      return r ? r.getAttribute("data-status") : null;
    });
    check("W2b F4: snoozed 201 turning 'stuck' (same turn_end_seen) reappears immediately in Problems",
      backInProblems === "stuck", JSON.stringify(backInProblems));

    // Finding 9 & 10: unified colour classes & plain-English footer buttons
    const labelsAndColours = await page.evaluate(() => ({
      btns: [...document.querySelectorAll(".ap-set-btn")].map(b => b.textContent),
      secNewColor: getComputedStyle(document.querySelector(".ap-sec-new")).color,
      secWorkColor: getComputedStyle(document.querySelector(".ap-sec-working")).color,
      secProbColor: getComputedStyle(document.querySelector(".ap-sec-problems")).color,
    }));
    check("W2b F10 & W6: footer toggles use plain English ('Header bar', 'Count badge', 'Status dots', 'Alerts', 'Command bar')",
      JSON.stringify(labelsAndColours.btns) === JSON.stringify(["Header bar", "Count badge", "Status dots", "Alerts", "Command bar"]), JSON.stringify(labelsAndColours));
    check("W2b F9: section headings match unified colours (Problems=red, New reply=green, Working=blue)",
      labelsAndColours.secProbColor === "rgb(247, 138, 142)" &&
      labelsAndColours.secNewColor === "rgb(127, 224, 179)" &&
      labelsAndColours.secWorkColor === "rgb(142, 197, 255)", JSON.stringify(labelsAndColours));

    // Finding 12: hide expanded panel & collapsed orb while Discord User Settings layer or image modal is open
    await page.evaluate(() => window.__openSettingsLayer(true));
    await page.waitForTimeout(80);
    const hidSettingsExp = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-root")).display === "none");
    await page.evaluate(() => window.__openSettingsLayer(false));
    await page.waitForTimeout(80);
    const showSettingsExp = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-root")).display !== "none");
    check("W2b F12: expanded panel hides under User Settings layer and returns when closed",
      hidSettingsExp && showSettingsExp, JSON.stringify({hidSettingsExp, showSettingsExp}));

    await page.locator('[data-act="collapse"]').click();
    await page.evaluate(() => window.__openImageModal(true));
    await page.waitForTimeout(80);
    const hidModalOrb = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-root")).display === "none");
    await page.evaluate(() => window.__openImageModal(false));
    await page.waitForTimeout(80);
    const showModalOrb = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-root")).display !== "none");
    check("W2b F12: docked orb hides under image viewer modal/backdrop and returns when closed",
      hidModalOrb && showModalOrb, JSON.stringify({hidModalOrb, showModalOrb}));

    check("no page errors (W2b F2/F3/F4/F9/F10/F12/F13)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // ---- Finding 8: missing ReadStateStore treats recent replies as new & warns in footer ----
  {
    const {context, page, errors} = await open(browser, {
      noReadState: true,
      store: {AgentsPanel: {state: {collapsed: false}}},
    });
    const noRs = await page.evaluate(() => ({
      newCount: document.querySelector('.ap-section[data-fold="newReply"] .ap-count').textContent,
      readCount: document.querySelector('.ap-section[data-fold="read"] .ap-count').textContent,
      warn: document.querySelector(".ap-read-warn") ? document.querySelector(".ap-read-warn").textContent : null,
      chipText: document.querySelector(".ap-summary").innerText.replace(/\s+/g, " "),
    }));
    check("W2b F8: missing ReadStateStore treats recent replies (201, 202, 203) as New reply (3) instead of burying them",
      noRs.newCount === "3" && noRs.readCount === "0", JSON.stringify(noRs));
    check("W2b F8: missing ReadStateStore displays footer warning",
      noRs.warn === "Can't read unread state — showing recent replies as new", JSON.stringify(noRs));
    check("no page errors (W2b F8)", errors.length === 0, errors.join("; "));
    await context.close();
  }
}

async function navigationFallbackW3(browser) {
  // 1. First path: getByKeys("transitionTo", "replaceWith")
  {
    const {context, page, errors} = await open(browser, {
      navMode: "keys",
      store: {AgentsPanel: {state: {collapsed: false}}},
    });
    await page.locator('.ap-row[data-channel-id="201"] .ap-row-main').click();
    const res = await page.evaluate(() => ({nav: window.__nav.slice(), src: window.plugin.navSource}));
    check("W3 Part A (first path): getByKeys('transitionTo','replaceWith') jumps to '/channels/100/201'",
      res.src === "keys" && res.nav[0] === "/channels/100/201", JSON.stringify(res));
    check("no page errors (W3 nav keys)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // 2. Fallback path: getByKeys returns undefined (live Discord!), bare-export "Transitioning to" resolves and works for panel rows AND toasts
  {
    const {context, page, errors} = await open(browser, {
      navMode: "fallback",
      selected: "204",
      store: {AgentsPanel: {state: {collapsed: false, showAlerts: true}}},
    });
    await page.locator('.ap-row[data-channel-id="201"] .ap-row-main').click();
    const rowRes = await page.evaluate(() => ({nav: window.__nav.slice(), src: window.plugin.navSource}));
    check("W3 Part A (fallback path): bare-export 'Transitioning to' jumps from panel row to '/channels/100/201'",
      rowRes.src === "bare" && rowRes.nav[0] === "/channels/100/201", JSON.stringify(rowRes));

    // Also verify toast jump uses the fallback nav cleanly
    const fin205 = JSON.parse(FIXTURE_RAW);
    fin205.conversations.find(c => c.channel_id === "205").status = "your-turn";
    await page.evaluate(raw => { window.__setFile(raw, 2000); window.plugin.tick(); }, JSON.stringify(fin205));
    await page.locator(".ap-toast-btn").click();
    const toastRes = await page.evaluate(() => window.__nav.slice());
    check("W3 Part A (fallback path): clicking finished-turn toast jumps to '/channels/100/205'",
      toastRes[1] === "/channels/100/205", JSON.stringify(toastRes));
    check("no page errors (W3 nav fallback)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // 3. None-found path: neither getByKeys nor bare-export exists -> plain note toast, no crash, no nav
  {
    const {context, page, errors} = await open(browser, {
      navMode: "none",
      store: {AgentsPanel: {state: {collapsed: false}}},
    });
    await page.locator('.ap-row[data-channel-id="201"] .ap-row-main').click();
    const noneRes = await page.evaluate(() => ({
      nav: window.__nav.slice(),
      src: window.plugin.navSource,
      toasts: window.__toasts.slice(),
    }));
    check("W3 Part A (none-found path): shows plain note toast instead of failing silently",
      noneRes.nav.length === 0 && noneRes.src === null &&
      noneRes.toasts.some(t => t.text === "Discord changed; this button can't work right now" && t.type === "error"), JSON.stringify(noneRes));
    check("no page errors (W3 nav none)", errors.length === 0, errors.join("; "));
    await context.close();
  }
}

async function commandBarAndBuilderW3(browser) {
  const {context, page, errors} = await open(browser, {
    viewport: {width: 1480, height: 900},
    selected: "204",
    pane: true,
    store: {AgentsPanel: {state: {collapsed: false}}},
  });
  // W6 default starts command bar collapsed to '...'; expand it to verify full command-bar & builder behavior.
  await page.locator('[data-cb="toggle"]').click();

  // 1. Mounts above main chat channelTextArea, NEVER inside side pane, NEVER overlaps reply bar / attachment tray / typing indicator
  const mountInfo = await page.evaluate(() => {
    document.getElementById("reply-bar").style.display = "block";
    document.getElementById("attach-tray").style.display = "block";
    document.getElementById("typing-bar").textContent = "claude · opus-4-5 is typing…";
    const bar = document.querySelector(".ap-cmdbar");
    const r = n => { const b = n.getBoundingClientRect(); return {x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height)}; };
    return {
      count: document.querySelectorAll(".ap-cmdbar").length,
      inMainForm: !!(bar && bar.parentElement && bar.parentElement.id === "main-form"),
      inPane: !!document.querySelector("#cp-pane .ap-cmdbar"),
      bar: bar ? r(bar) : null,
      reply: r(document.getElementById("reply-bar")),
      attach: r(document.getElementById("attach-tray")),
      typing: r(document.getElementById("typing-bar")),
      slashTip: document.querySelector(".ap-cb-slash") ? document.querySelector(".ap-cb-slash").title : "",
    };
  });
  check("W3 cmdbar mounts once inside main chat form (never in side pane)",
    mountInfo.count === 1 && mountInfo.inMainForm && !mountInfo.inPane, JSON.stringify(mountInfo));
  check("W3 cmdbar does not overlap reply bar, attachment tray, or typing indicator",
    mountInfo.bar && !overlap(mountInfo.bar, mountInfo.reply) && !overlap(mountInfo.bar, mountInfo.attach) && !overlap(mountInfo.bar, mountInfo.typing),
    JSON.stringify(mountInfo));
  check("W3 '/' button tooltip states main chat only", /main chat only/i.test(mountInfo.slashTip), mountInfo.slashTip);

  // 2. Exact 13 default chips (Finding 13: '/model' labeled 'show model')
  const defaultLabels = await page.evaluate(() => [...document.querySelectorAll(".ap-cb-chip")].map(b => b.textContent));
  const wantDefaults = [
    "update?", "next?", "tldr?", "explain in simple words",
    "git status", "anything uncommitted?", "local cleanup?", "pr links?",
    "get it reviewed by opus sub agents", "compact", "/pause", "/unpause", "show model",
  ];
  check("W3 default chips match the exact 13 plan items (with plain 'show model' label)",
    JSON.stringify(defaultLabels) === JSON.stringify(wantDefaults), JSON.stringify(defaultLabels));

  // 3. Click chip into empty box -> inserts text, focuses, caret at end, NEVER sends, NEVER touches pane
  await page.locator('.ap-cb-chip', {hasText: /^update\?$/}).click();
  await page.waitForTimeout(60);
  const emptyIns = await page.evaluate(() => {
    const box = document.getElementById("main-box");
    const sel = window.getSelection();
    const caretAtEnd = !!(sel && sel.rangeCount > 0 && sel.isCollapsed && box.contains(sel.anchorNode));
    return {
      text: box.textContent,
      paneText: document.getElementById("pane-box").textContent,
      sends: window.__sends,
      sendMsgs: window.__sendMessageCalls.length,
      caretAtEnd,
    };
  });
  check("W3 chip click into empty box inserts 'update?' with caret at end, never sends, never touches pane",
    emptyIns.text === "update?" && emptyIns.paneText === "" && emptyIns.sends === 0 && emptyIns.sendMsgs === 0 && emptyIns.caretAtEnd,
    JSON.stringify(emptyIns));

  // 4. Click chip into non-empty box with caret in the MIDDLE of text -> moves caret to END, adds space, appends, NEVER replaces!
  await page.evaluate(() => {
    const box = document.getElementById("main-box");
    box.textContent = "check this";
    const tn = box.firstChild;
    const range = document.createRange();
    range.setStart(tn, 5); // middle of "check this"
    range.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await page.locator('.ap-cb-chip', {hasText: /^git status$/}).click();
  await page.waitForTimeout(60);
  const appendIns = await page.evaluate(() => ({
    text: document.getElementById("main-box").textContent,
    sends: window.__sends,
    sendMsgs: window.__sendMessageCalls.length,
  }));
  check("W3 chip click into non-empty box (caret mid-text) adds space and appends at end without replacing",
    appendIns.text === "check this git status" && appendIns.sends === 0 && appendIns.sendMsgs === 0, JSON.stringify(appendIns));

  // 5. No double space when box already ends with a space
  await page.evaluate(() => { document.getElementById("main-box").textContent = "hello "; });
  await page.locator('.ap-cb-chip', {hasText: /^next\?$/}).click();
  await page.waitForTimeout(60);
  const noDoubleSpace = await page.evaluate(() => document.getElementById("main-box").textContent);
  check("W3 chip append does not add double space when box ends with space", noDoubleSpace === "hello next?", JSON.stringify(noDoubleSpace));

  // 6. Smart 'compact' chip switches with working state: working 204 -> tmux phrase; your-turn 201 -> /compact
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
  await page.locator('.ap-cb-chip[data-smart="compact"]').click();
  await page.waitForTimeout(60);
  const compactWork = await page.evaluate(() => document.getElementById("main-box").textContent);
  check("W3 smart compact chip while working (204) inserts 'queue compact using tmux send keys'",
    compactWork === "queue compact using tmux send keys", JSON.stringify(compactWork));

  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; window.__selectChannel("201"); });
  await page.waitForTimeout(80);
  await page.locator('.ap-cb-chip[data-smart="compact"]').click();
  await page.waitForTimeout(60);
  const compactIdle = await page.evaluate(() => document.getElementById("main-box").textContent);
  check("W3 smart compact chip while not working (201) inserts '/compact'",
    compactIdle === "/compact", JSON.stringify(compactIdle));

  // 7. Non-CCDM channel 999 hides "/" builder button while keeping chips
  await page.evaluate(() => window.__selectChannel("999"));
  await page.waitForTimeout(80);
  const nonCcdm = await page.evaluate(() => ({
    chips: document.querySelectorAll(".ap-cb-chip").length,
    slash: document.querySelectorAll(".ap-cb-slash").length,
  }));
  check("W3 non-CCDM channel 999 hides '/' builder button and keeps chip row",
    nonCcdm.chips === 13 && nonCcdm.slash === 0, JSON.stringify(nonCcdm));

  // Cmd+Shift+; does NOT open builder on non-CCDM channel 999
  await page.keyboard.press("Meta+Shift+Semicolon");
  check("W3 Cmd+Shift+; does not open builder on non-CCDM channel", (await page.locator(".ap-builder").count()) === 0);

  // Switch back to working thread 204
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; window.__selectChannel("204"); });
  await page.waitForTimeout(80);

  // 8. Narrow viewport: chip track scrolls sideways
  await page.setViewportSize({width: 960, height: 820});
  await page.waitForTimeout(80);
  const scrollInfo = await page.evaluate(() => {
    const t = document.querySelector(".ap-cb-track");
    return {sw: t.scrollWidth, cw: t.clientWidth, overflowX: getComputedStyle(t).overflowX};
  });
  check("W3 narrow viewport: chip track scrolls sideways without wrapping",
    scrollInfo.sw > scrollInfo.cw && scrollInfo.overflowX === "auto", JSON.stringify(scrollInfo));
  await page.setViewportSize({width: 1480, height: 900});
  await page.waitForTimeout(60);

  // 9. Collapsing to "⋯" shifts message list by 0 px and persists in BdApi.Data("AgentsPanel", "chips")
  const hBeforeCollapse = await page.evaluate(() => ({
    barH: Math.round(document.querySelector(".ap-cmdbar").getBoundingClientRect().height),
    mainH: Math.round(document.getElementById("main").getBoundingClientRect().height),
  }));
  await page.locator('[data-cb="toggle"]').click();
  const hAfterCollapse = await page.evaluate(() => ({
    barH: Math.round(document.querySelector(".ap-cmdbar").getBoundingClientRect().height),
    mainH: Math.round(document.getElementById("main").getBoundingClientRect().height),
    chips: document.querySelectorAll(".ap-cb-chip").length,
    saved: window.__store.AgentsPanel.chips && window.__store.AgentsPanel.chips.collapsed,
  }));
  check("W3 collapsing command bar hides chips with 0 px vertical shift and persists collapsed state",
    hAfterCollapse.chips === 0 && hAfterCollapse.barH === hBeforeCollapse.barH && hAfterCollapse.mainH === hBeforeCollapse.mainH && hAfterCollapse.saved === true,
    JSON.stringify({hBeforeCollapse, hAfterCollapse}));
  // Expand back
  await page.locator('[data-cb="toggle"]').click();
  check("W3 expanding command bar restores chips", (await page.locator(".ap-cb-chip").count()) === 13);

  // 10. "+" button: empty box toast, then creates new chip from box text
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; window.__toasts.length = 0; });
  await page.locator('[data-cb="add"]').click();
  check("W3 '+' with empty box shows plain-English toast",
    await page.evaluate(() => window.__toasts.some(t => /Type something in the message box first/i.test(t.text))));

  await page.evaluate(() => { document.getElementById("main-box").textContent = "run full test suite"; });
  await page.locator('[data-cb="add"]').click();
  const afterAdd = await page.evaluate(() => [...document.querySelectorAll(".ap-cb-chip")].map(b => b.textContent));
  check("W3 '+' with box text adds new chip 'run full test suite'",
    afterAdd.length === 14 && afterAdd[13] === "run full test suite", JSON.stringify(afterAdd));

  // 11. Right-click chip menu: Edit, Move left, Move right, Delete, Sort by most used, Reset defaults
  const addedChip = page.locator(".ap-cb-chip").last();
  await addedChip.click({button: "right"});
  check("W3 right-click on chip opens menu with Edit/Move/Delete/Sort/Reset", (await page.locator(".ap-cb-menu").count()) === 1);
  await page.locator('.ap-cb-menu [data-mact="edit"]').click();
  await page.locator('.ap-cb-editor [data-field="label"]').fill("full tests");
  await page.locator('.ap-cb-editor [data-field="text"]').fill("please run the full test suite");
  await page.locator(".ap-cb-editor .ap-cbe-save").click();
  const afterEdit = await page.evaluate(() => {
    const chips = [...document.querySelectorAll(".ap-cb-chip")];
    const last = chips[chips.length - 1];
    return {label: last.textContent, title: last.title};
  });
  check("W3 right-click Edit updates chip label & insert text",
    afterEdit.label === "full tests" && afterEdit.title.includes("please run the full test suite"), JSON.stringify(afterEdit));

  // Move left
  await page.locator(".ap-cb-chip").last().click({button: "right"});
  await page.locator('.ap-cb-menu [data-mact="left"]').click();
  const afterMoveL = await page.evaluate(() => [...document.querySelectorAll(".ap-cb-chip")].slice(-2).map(b => b.textContent));
  check("W3 right-click Move left moves chip one position left",
    JSON.stringify(afterMoveL) === JSON.stringify(["full tests", "show model"]), JSON.stringify(afterMoveL));

  // Move right
  await page.locator('.ap-cb-chip', {hasText: /^full tests$/}).click({button: "right"});
  await page.locator('.ap-cb-menu [data-mact="right"]').click();
  const afterMoveR = await page.evaluate(() => [...document.querySelectorAll(".ap-cb-chip")].slice(-2).map(b => b.textContent));
  check("W3 right-click Move right moves chip back right",
    JSON.stringify(afterMoveR) === JSON.stringify(["show model", "full tests"]), JSON.stringify(afterMoveR));

  // Delete
  await page.locator('.ap-cb-chip', {hasText: /^full tests$/}).click({button: "right"});
  await page.locator('.ap-cb-menu [data-mact="delete"]').click();
  check("W3 right-click Delete removes chip", (await page.locator(".ap-cb-chip").count()) === 13);

  // Sort by most used: click 'tldr?' 3 times, enable sort -> 'tldr?' becomes first!
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
  for (let i = 0; i < 3; i++) await page.locator('.ap-cb-chip', {hasText: /^tldr\?$/}).click();
  await page.locator(".ap-cb-chip").first().click({button: "right"});
  await page.locator('.ap-cb-menu [data-mact="sort"]').click();
  const firstSorted = await page.evaluate(() => document.querySelector(".ap-cb-chip").textContent);
  check("W3 'Sort by most used' moves most-clicked chip ('tldr?') to front", firstSorted === "tldr?", firstSorted);
  // Turn sort off & reset defaults
  await page.locator(".ap-cb-chip").first().click({button: "right"});
  await page.locator('.ap-cb-menu [data-mact="sort"]').click();
  await page.locator(".ap-cb-chip").first().click({button: "right"});
  await page.locator('.ap-cb-menu [data-mact="reset"]').click();
  check("W3 'Reset default chips' restores original order ('update?' first)",
    (await page.evaluate(() => document.querySelector(".ap-cb-chip").textContent)) === "update?");

  // 12. "/" CCDM Command Builder — all 4 forms + exact command strings + provider/account warning + draft guard + shortcut
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
  await page.keyboard.press("Meta+Shift+Semicolon");
  check("W3 Cmd+Shift+; opens '/' command builder on CCDM thread 204", (await page.locator(".ap-builder").count()) === 1);
  await page.keyboard.press("Escape");
  check("W3 Escape closes '/' command builder", (await page.locator(".ap-builder").count()) === 0);

  // Open via "/" button -> defaults to "Change thread" with 204's values prefilled from choices
  await page.locator('[data-cb="builder"]').click();
  const prefill = await page.evaluate(() => ({
    provider: document.querySelector('.ap-builder [data-bfield="provider"]').value,
    account: document.querySelector('.ap-builder [data-bfield="account"]').value,
    model: document.querySelector('.ap-builder [data-bfield="model"]').value,
    effort: document.querySelector('.ap-builder [data-bfield="effort"]').value,
    preview: document.querySelector(".ap-builder .ap-b-preview").textContent,
    warn: !!document.querySelector(".ap-builder .ap-b-warn"),
  }));
  check("W3 builder Change thread prefills open thread 204 values (claude/work-max/claude-opus-4-5/high), preview '/config', no warning",
    prefill.provider === "claude" && prefill.account === "work-max" && prefill.model === "claude-opus-4-5" &&
    prefill.effort === "high" && prefill.preview === "/config" && !prefill.warn, JSON.stringify(prefill));

  // Change model + effort -> exact "/config model=claude-sonnet-4-5 effort=medium" and NO warning
  await page.locator('.ap-builder [data-bfield="model"]').selectOption("claude-sonnet-4-5");
  await page.locator('.ap-builder [data-bfield="effort"]').selectOption("medium");
  const modEff = await page.evaluate(() => ({
    preview: document.querySelector(".ap-builder .ap-b-preview").textContent,
    warn: !!document.querySelector(".ap-builder .ap-b-warn"),
  }));
  check("W3 builder Change thread (model + effort): exact '/config model=claude-sonnet-4-5 effort=medium', no warning",
    modEff.preview === "/config model=claude-sonnet-4-5 effort=medium" && !modEff.warn, JSON.stringify(modEff));

  // Insert it into empty box
  await page.locator('.ap-builder [data-bgo="change"]').click();
  const insCfg1 = await page.evaluate(() => document.getElementById("main-box").textContent);
  check("W3 builder inserts exact '/config model=claude-sonnet-4-5 effort=medium' into empty box and closes",
    insCfg1 === "/config model=claude-sonnet-4-5 effort=medium" && (await page.locator(".ap-builder").count()) === 0, insCfg1);

  // Builder draft guard: box now has text -> attempting builder insert REFUSES and keeps draft + clipboard untouched!
  await page.evaluate(() => { window.__clip.length = 0; window.__toasts.length = 0; });
  await page.locator('[data-cb="builder"]').click();
  await page.locator('.ap-builder [data-bgo="change"]').click();
  const builderDraftGuard = await page.evaluate(() => ({
    text: document.getElementById("main-box").textContent,
    clip: window.__clip.slice(),
    toasts: window.__toasts.slice(),
    stillOpen: !!document.querySelector(".ap-builder"),
  }));
  check("W3 builder refuses slash insert when box is not empty (draft & clipboard untouched, warning toast)",
    builderDraftGuard.text === "/config model=claude-sonnet-4-5 effort=medium" &&
    builderDraftGuard.clip.length === 0 &&
    builderDraftGuard.toasts.some(t => /draft/i.test(t.text) && t.type === "warning"), JSON.stringify(builderDraftGuard));

  // Clear box and test provider/account change warning + exact command
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
  await page.locator('.ap-builder [data-bfield="account"]').selectOption("personal");
  const acctWarn = await page.evaluate(() => ({
    preview: document.querySelector(".ap-builder .ap-b-preview").textContent,
    warn: document.querySelector(".ap-builder .ap-b-warn") ? document.querySelector(".ap-builder .ap-b-warn").textContent : null,
  }));
  check("W3 builder account change shows fresh-conversation warning & exact '/config account=personal'",
    acctWarn.preview === "/config account=personal" && acctWarn.warn === "Starts a fresh conversation; CCDM will ask you to ✅", JSON.stringify(acctWarn));

  await page.locator('.ap-builder [data-bfield="provider"]').selectOption("codex");
  const provWarn = await page.evaluate(() => ({
    preview: document.querySelector(".ap-builder .ap-b-preview").textContent,
    warn: document.querySelector(".ap-builder .ap-b-warn") ? document.querySelector(".ap-builder .ap-b-warn").textContent : null,
  }));
  check("W3 builder provider change auto-switches account/model, shows warning & exact '/config provider=codex account=dev-pro model=gpt-5-codex'",
    provWarn.preview === "/config provider=codex account=dev-pro model=gpt-5-codex" &&
    provWarn.warn === "Starts a fresh conversation; CCDM will ask you to ✅", JSON.stringify(provWarn));

  // Tab 2: New thread (name only + full flags + first message)
  await page.locator('.ap-builder [data-btab="new"]').click();
  await page.locator('.ap-builder [data-bfield="name"]').fill("quick check");
  const thMinimal = await page.evaluate(() => document.querySelector(".ap-builder .ap-b-preview").textContent);
  check("W3 builder New thread (name only): exact '/thread quick-check'", thMinimal === "/thread quick-check", thMinimal);

  await page.locator('.ap-builder [data-bfield="name"]').fill("fix auth");
  await page.locator('.ap-builder [data-bfield="provider"]').selectOption("claude");
  await page.locator('.ap-builder [data-bfield="account"]').selectOption("work-max");
  await page.locator('.ap-builder [data-bfield="model"]').selectOption("claude-opus-4-5");
  await page.locator('.ap-builder [data-bfield="effort"]').selectOption("high");
  await page.locator('.ap-builder [data-bfield="message"]').fill("Check token refresh");
  const thFull = await page.evaluate(() => document.querySelector(".ap-builder .ap-b-preview").textContent);
  const wantThread = "/thread fix-auth --provider claude --account work-max --model claude-opus-4-5 --effort high Check token refresh";
  check("W3 builder New thread (full): exact CCDM /thread command syntax", thFull === wantThread, thFull);
  await page.locator('.ap-builder [data-bgo="new"]').click();
  check("W3 builder New thread inserts exact command into box",
    (await page.evaluate(() => document.getElementById("main-box").textContent)) === wantThread);

  // Tab 3: Restart / fresh -> "/restart" and "/clear"
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
  await page.locator('[data-cb="builder"]').click();
  await page.locator('.ap-builder [data-btab="restart"]').click();
  await page.locator('.ap-builder [data-bgo="restart"]').click();
  check("W3 builder Restart inserts exact '/restart'",
    (await page.evaluate(() => document.getElementById("main-box").textContent)) === "/restart");

  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
  await page.locator('[data-cb="builder"]').click();
  await page.locator('.ap-builder [data-btab="restart"]').click();
  await page.locator('.ap-builder [data-bgo="clear"]').click();
  check("W3 builder Fresh start inserts exact '/clear'",
    (await page.evaluate(() => document.getElementById("main-box").textContent)) === "/clear");

  // Tab 4: Close -> red button inserts exact "/close"
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
  await page.locator('[data-cb="builder"]').click();
  await page.locator('.ap-builder [data-btab="close"]').click();
  const closeRed = await page.evaluate(() => {
    const b = document.querySelector('.ap-builder [data-bgo="close"]');
    const tab = document.querySelector('.ap-builder [data-btab="close"]');
    return {bg: getComputedStyle(b).backgroundColor, cls: b.className, tabCls: tab.className};
  });
  check("W3 builder Close button styled in red",
    closeRed.cls.includes("ap-b-danger") && closeRed.bg === "rgb(242, 86, 92)", JSON.stringify(closeRed));
  await page.locator('.ap-builder [data-bgo="close"]').click();
  check("W3 builder Close inserts exact '/close'",
    (await page.evaluate(() => document.getElementById("main-box").textContent)) === "/close");

  // Verify sendMessage spy + Enter sends are BOTH 0 across every single chip & builder action!
  const sendAudit = await page.evaluate(() => ({sends: window.__sends, sendMessageCalls: window.__sendMessageCalls.length}));
  check("W3 send spy: 0 sendMessage calls and 0 Enter sends across all chip & builder actions",
    sendAudit.sends === 0 && sendAudit.sendMessageCalls === 0, JSON.stringify(sendAudit));

  // 13. DOM write hygiene: unchanged ticks cause 0 rewrites to command bar
  const cw0 = await page.evaluate(() => window.plugin.cmdBarWrites);
  await page.evaluate(() => { window.plugin.tick(); window.plugin.tick(); });
  const cw1 = await page.evaluate(() => window.plugin.cmdBarWrites);
  check("W3 DOM hygiene: unchanged ticks cause 0 command-bar DOM rewrites", cw1 === cw0, JSON.stringify({cw0, cw1}));

  // 14. Footer "Command bar" switch turns it off & persists, then back on
  await page.locator('[data-act="toggle-cmdbar"]').click();
  const offState = await page.evaluate(() => ({
    bars: document.querySelectorAll(".ap-cmdbar").length,
    saved: window.__store.AgentsPanel.state.showCommandBar,
  }));
  check("W3 footer 'Command bar' toggle off removes bar and persists", offState.bars === 0 && offState.saved === false, JSON.stringify(offState));
  await page.locator('[data-act="toggle-cmdbar"]').click();
  check("W3 footer 'Command bar' toggle on restores bar", (await page.locator(".ap-cmdbar").count()) === 1);

  // 15. stop() removes command bar, builder, chip menus, and all listeners cleanly
  await page.locator('[data-cb="builder"]').click();
  await page.evaluate(() => window.plugin.stop());
  const stopClean = await page.evaluate(() => ({
    cmdBar: document.querySelectorAll(".ap-cmdbar, .ap-builder, .ap-cb-menu, .ap-cb-editor").length,
    listeners: window.__listenerCount(),
    intervals: window.__activeIntervals.size,
  }));
  check("W3 stop() removes command bar, builder, chip menus, listeners, and timers",
    stopClean.cmdBar === 0 && stopClean.listeners === 0 && stopClean.intervals === 0, JSON.stringify(stopClean));

  check("no page errors (commandBarAndBuilderW3)", errors.length === 0, errors.join("; "));
  await context.close();

  // 16. Reload persistence: collapsed state saved in BdApi.Data("AgentsPanel", "chips") starts collapsed
  const pers = await open(browser, {
    selected: "204",
    store: {AgentsPanel: {chips: {collapsed: true, sortByUsage: false, items: [{id: "d1", label: "update?", text: "update?", clicks: 0}]}}},
  });
  const persRes = await pers.page.evaluate(() => ({
    bar: !!document.querySelector(".ap-cmdbar.ap-cb-collapsed"),
    chips: document.querySelectorAll(".ap-cb-chip").length,
  }));
  check("W3 collapsed chip-row state persists across reload", persRes.bar && persRes.chips === 0 && pers.errors.length === 0, JSON.stringify(persRes));
  await pers.context.close();
}

async function reviewFindingsW3b(browser) {
  // ---- Must-Fix 1 (covered observer cost), Findings 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13 ----
  {
    const {context, page, errors} = await open(browser, {
      viewport: {width: 1480, height: 900},
      selected: "204",
      pane: true,
      store: {AgentsPanel: {state: {collapsed: false, showAlerts: true, right: 290, y: 92}}},
    });
    // Expand command bar from W6 collapsed default for W3b chip/builder checks.
    await page.locator('[data-cb="toggle"]').click();

    // Must-Fix 1: 50 typing mutations + 50 mouseovers + message additions inside #main -> 0 covered checks!
    const c0 = await page.evaluate(() => window.plugin.coveredChecks);
    await page.evaluate(() => {
      const main = document.getElementById("main");
      const box = document.getElementById("main-box");
      const added = [];
      for (let i = 0; i < 50; i++) {
        const d = document.createElement("div");
        d.className = "msg hover_" + i;
        d.textContent = "simulated message " + i;
        main.appendChild(d);
        added.push(d);
        d.style.opacity = String(0.9 + (i % 2) * 0.1);
        box.textContent = "typing char " + i;
      }
      box.textContent = "";
      for (const d of added) d.remove();
    });
    await page.waitForTimeout(80);
    const cAfterTyping = await page.evaluate(() => window.plugin.coveredChecks);
    check("W3b MF1: 50 chat DOM mutations + typing + style tweaks trigger 0 covered checks",
      cAfterTyping === c0, JSON.stringify({c0, cAfterTyping}));

    // Must-Fix 1: while hidden, layer changes trigger 0 covered checks; when visible, Settings still hides panel within 1 frame
    await page.evaluate(() => { window.__setHidden(true); window.__openSettingsLayer(true); window.__openSettingsLayer(false); });
    await page.waitForTimeout(60);
    const cWhileHidden = await page.evaluate(() => window.plugin.coveredChecks);
    check("W3b MF1: layer changes while document.hidden trigger 0 covered checks", cWhileHidden === c0, JSON.stringify({c0, cWhileHidden}));
    await page.evaluate(() => window.__setHidden(false));
    await page.waitForTimeout(60);

    // Must-Fix 1: observeLayers releases disconnected nodes
    const prunedOk = await page.evaluate(() => {
      const dummy = document.createElement("div");
      dummy.className = "layerContainer_temp";
      document.getElementById("app-mount").appendChild(dummy);
      window.plugin.observeLayers();
      const had = window.plugin.observedLayers.has(dummy);
      dummy.remove();
      window.plugin.observeLayers();
      const after = window.plugin.observedLayers.has(dummy);
      return had && !after;
    });
    check("W3b MF1: observeLayers releases disconnected layer nodes", prunedOk);

    // Must-Fix 2: dynamic <style id="ccdm-dots"> emits ONLY custom-property rules (0 [class*=...], 0 @keyframes),
    // and rewriting minute tag does NOT restart pulse animation or touch <style id="ccdm-dots-base">
    const styleCheck = await page.evaluate(() => {
      const base = document.getElementById("ccdm-dots-base");
      const dyn = document.getElementById("ccdm-dots");
      const baseBefore = base ? base.textContent : "";
      const dynText = dyn ? dyn.textContent : "";
      const hasClassSelInDyn = /\[class\*/.test(dynText);
      const hasKeyframesInDyn = /@keyframes/.test(dynText);
      const el204 = document.querySelector('[data-list-item-id="channels___204"] [class*="name_"]');
      const animsBefore = typeof el204.getAnimations === "function" ? el204.getAnimations({subtree: true}).map(a => a.startTime) : [];
      window.__setNow(Date.now() + 65000);
      window.plugin.updateDotsStyle();
      const animsAfter = typeof el204.getAnimations === "function" ? el204.getAnimations({subtree: true}).map(a => a.startTime) : [];
      const baseUnchanged = base && base.textContent === baseBefore;
      const animName = getComputedStyle(el204, "::before").animationName;
      return {hasBase: !!base, hasClassSelInDyn, hasKeyframesInDyn, baseUnchanged, animName, animsBefore, animsAfter};
    });
    check("W3b MF2: <style id='ccdm-dots'> has 0 [class*=...] selectors & 0 @keyframes; base style untouched across minute rewrite",
      styleCheck.hasBase && !styleCheck.hasClassSelInDyn && !styleCheck.hasKeyframesInDyn && styleCheck.baseUnchanged && styleCheck.animName === "ccdm-pulse",
      JSON.stringify(styleCheck));

    // Finding 3: slash chips (/pause, /unpause, show model -> /model, smart compact) REFUSE when box has a draft
    for (const label of ["/pause", "/unpause", "show model", "compact"]) {
      await page.evaluate(() => {
        document.getElementById("main-box").textContent = "fix the bug";
        window.__clip.length = 0;
        window.__toasts.length = 0;
      });
      await page.locator(".ap-cb-chip", {hasText: new RegExp("^" + label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$")}).click();
      await page.waitForTimeout(40);
      const res = await page.evaluate(() => ({
        text: document.getElementById("main-box").textContent,
        clip: window.__clip.length,
        warn: window.__toasts.some(t => /draft/i.test(t.text) && t.type === "warning"),
      }));
      check("W3b F3: slash chip '" + label + "' refuses on draft 'fix the bug' without touching box or clipboard",
        res.text === "fix the bug" && res.clip === 0 && res.warn, JSON.stringify(res));
    }
    // Whitespace-only draft (Finding 11) also refuses slash chip so /compact never lands after a newline
    await page.evaluate(() => {
      document.getElementById("main-box").textContent = "  \n";
      window.__toasts.length = 0;
    });
    await page.locator('.ap-cb-chip[data-smart="compact"]').click();
    check("W3b F11: whitespace/newline-only draft refuses slash chip (no command after newline)",
      await page.evaluate(() => document.getElementById("main-box").textContent === "  \n" && window.__toasts.some(t => t.type === "warning")));
    // Phrase chip still appends cleanly on a draft
    await page.evaluate(() => { document.getElementById("main-box").textContent = "fix the bug"; });
    await page.locator(".ap-cb-chip", {hasText: /^update\?$/}).click();
    check("W3b F3: phrase chip 'update?' still appends cleanly on existing draft",
      (await page.evaluate(() => document.getElementById("main-box").textContent)) === "fix the bug update?");

    // Finding 10: chip mousedown does not steal focus away from #main-box
    const focusKept = await page.evaluate(() => {
      const box = document.getElementById("main-box");
      box.focus();
      const chip = document.querySelector(".ap-cb-chip");
      const ev = new MouseEvent("mousedown", {bubbles: true, cancelable: true});
      chip.dispatchEvent(ev);
      return ev.defaultPrevented && document.activeElement === box;
    });
    check("W3b F10: chip mousedown prevents default so focus stays in message box", focusKept);

    // Finding 7: inline message edit form/textbox inside #main is NEVER targeted by chip click or command bar
    await page.evaluate(() => {
      document.getElementById("main-box").textContent = "";
      const main = document.getElementById("main");
      const item = document.createElement("div");
      item.className = "messageListItem_m1";
      item.id = "chat-messages-204-777";
      const form = document.createElement("form");
      const editBox = document.createElement("div");
      editBox.id = "inline-edit-box";
      editBox.setAttribute("role", "textbox");
      editBox.setAttribute("contenteditable", "true");
      editBox.textContent = "old message being edited";
      form.appendChild(editBox);
      item.appendChild(form);
      main.insertBefore(item, main.firstChild);
      window.plugin.renderCommandBar();
    });
    await page.locator(".ap-cb-chip", {hasText: /^next\?$/}).click();
    const inlineRes = await page.evaluate(() => {
      const res = {
        editBox: document.getElementById("inline-edit-box").textContent,
        mainBox: document.getElementById("main-box").textContent,
        barParent: document.querySelector(".ap-cmdbar").parentElement.id,
      };
      document.getElementById("chat-messages-204-777").remove();
      return res;
    });
    check("W3b F7: with inline message edit open, chip inserts into main composer box and never touches inline edit",
      inlineRes.editBox === "old message being edited" && inlineRes.mainBox === "next?" && inlineRes.barParent === "main-form",
      JSON.stringify(inlineRes));

    // Finding 4 & 5 & 11 & 13: builder draft preserved across outside click & channel switch; textarea keeps newlines; quotes stripped; labels updated
    await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
    await page.locator('[data-cb="builder"]').click();
    const tabLabels = await page.evaluate(() => [...document.querySelectorAll(".ap-builder .ap-b-tab")].map(b => b.textContent));
    check("W3b F13: builder tab uses plain 'Restart · Start over'", tabLabels.includes("Restart · Start over"), JSON.stringify(tabLabels));
    await page.locator('.ap-builder [data-btab="new"]').click();
    const newTabMeta = await page.evaluate(() => ({
      tag: document.querySelector('.ap-builder [data-bfield="message"]').tagName,
      blankOpt: document.querySelector('.ap-builder [data-bfield="provider"] option').textContent,
    }));
    check("W3b F5/F13: New thread first-message field is a <textarea> and blank option says 'Project default'",
      newTabMeta.tag === "TEXTAREA" && newTabMeta.blankOpt === "Project default", JSON.stringify(newTabMeta));

    await page.locator('.ap-builder [data-bfield="name"]').fill('fix "auth" bug');
    await page.locator('.ap-builder [data-bfield="message"]').fill("line one\nline two");
    const multiPreview = await page.evaluate(() => document.querySelector(".ap-builder .ap-b-preview").textContent);
    check("W3b F5/F11: New thread strips quotes from name and preserves newlines in first message",
      multiPreview === "/thread fix-auth-bug line one\nline two", JSON.stringify(multiPreview));

    // Click inside #main-box -> builder stays open!
    await page.locator("#main-box").click();
    check("W3b F4: clicking into message box keeps builder open", (await page.locator(".ap-builder").count()) === 1);

    // Click outside (on chat header) -> closes builder, but reopening restores the exact draft!
    await page.locator(".title_q7").click({position: {x: 10, y: 10}});
    check("W3b F4: outside click closes builder", (await page.locator(".ap-builder").count()) === 0);
    await page.locator('[data-cb="builder"]').click();
    const restoredAfterClick = await page.evaluate(() => ({
      name: document.querySelector('.ap-builder [data-bfield="name"]').value,
      msg: document.querySelector('.ap-builder [data-bfield="message"]').value,
    }));
    check("W3b F4: reopening builder after outside click restores typed name and multi-line message",
      restoredAfterClick.name === 'fix "auth" bug' && restoredAfterClick.msg === "line one\nline two", JSON.stringify(restoredAfterClick));

    // Switch channel and back -> draft for 204 STILL preserved; insert clears draft and preserves newlines in #main-box!
    await page.evaluate(() => { window.__selectChannel("201"); window.__selectChannel("204"); });
    await page.locator('[data-cb="builder"]').click();
    await page.locator('.ap-builder [data-bgo="new"]').click();
    const insertedMulti = await page.evaluate(() => ({
      text: document.getElementById("main-box").textContent,
      cleared: !window.plugin.builderDrafts.has("204"),
    }));
    check("W3b F4/F5: draft survives channel switch, inserts multi-line command cleanly, and clears draft on success",
      insertedMulti.text === "/thread fix-auth-bug line one\nline two" && insertedMulti.cleared, JSON.stringify(insertedMulti));

    // Finding 6 & 12: top-right toast placement (clear of command bar/box) + open side pane suppresses toast!
    // Thread 206 is open in #cp-pane (data-cp-id="206"): working -> your-turn on 206 must show 0 toasts!
    const paneWork = JSON.parse(FIXTURE_RAW);
    paneWork.conversations.find(c => c.channel_id === "206").status = "working";
    await page.evaluate(raw => { window.__setFile(raw, 5000); window.plugin.tick(); }, JSON.stringify(paneWork));
    const paneDone = JSON.parse(FIXTURE_RAW);
    paneDone.conversations.find(c => c.channel_id === "206").status = "your-turn";
    await page.evaluate(raw => { window.__setFile(raw, 6000); window.plugin.tick(); }, JSON.stringify(paneDone));
    check("W3b F12: finished thread 206 open in ChannelPanes side pane emits 0 alert toasts",
      (await page.locator(".ap-toast").count()) === 0);

    // Thread 205 is NOT open in main chat or pane -> toast appears at TOP-RIGHT, clear of typing area!
    const fin205 = JSON.parse(JSON.stringify(paneDone));
    fin205.conversations.find(c => c.channel_id === "205").status = "your-turn";
    await page.evaluate(raw => { window.__setFile(raw, 7000); window.plugin.tick(); }, JSON.stringify(fin205));
    const toastPos = await page.evaluate(() => {
      const t = document.querySelector(".ap-toasts");
      const r = t.getBoundingClientRect();
      const cb = document.querySelector(".ap-cmdbar").getBoundingClientRect();
      return {top: Math.round(r.top), right: Math.round(window.innerWidth - r.right), barTop: Math.round(cb.top)};
    });
    check("W3b F6: alert toast sits at top-right below header (top <= 110, right <= 30, far above command bar)",
      toastPos.top <= 110 && toastPos.right <= 30 && toastPos.top + 80 < toastPos.barTop, JSON.stringify(toastPos));

    // Finding 8: ChannelStore bursts with unchanged data cause 0 wasted panel re-renders
    const pr0 = await page.evaluate(() => window.plugin.panelRenders);
    await page.evaluate(() => {
      for (let i = 0; i < 10; i++) window.plugin.stores.ChannelStore.emit();
    });
    await page.waitForTimeout(80);
    const pr1 = await page.evaluate(() => window.plugin.panelRenders);
    check("W3b F8: 10 unchanged ChannelStore events cause 0 panel re-renders", pr1 === pr0, JSON.stringify({pr0, pr1}));

    // Finding 9: .ap-cmdbar has no z-index stacking context
    const cmdZ = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-cmdbar")).zIndex);
    check("W3b F9: .ap-cmdbar has z-index 'auto' so autocomplete lists draw over it", cmdZ === "auto", cmdZ);

    // Finding 13: sidebar hover card on parent channel 1001 says 'waiting on you (seen)' instead of 'read'
    const r1001 = await rect(page, '[data-list-item-id="channels___1001"]');
    await page.mouse.move(r1001.x + 40, r1001.y + 14);
    await page.waitForTimeout(80);
    const hover1001 = await page.evaluate(() => {
      const c = document.querySelector(".ap-nav-card");
      return c ? c.innerText : "";
    });
    check("W3b F13 & W6: parent hover card uses unified 'your turn (seen)' wording",
      /your turn \(seen\)/.test(hover1001), hover1001);

    check("no page errors (W3b F1-F13)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // ---- Must-Fix 2 Performance Benchmark: 12,000-element page + 140 CCDM IDs ----
  {
    const bigData = JSON.parse(FIXTURE_RAW);
    const kinds = ["working", "your-turn", "failed", "stuck", "paused", "idle"];
    bigData.conversations = [];
    for (let i = 0; i < 140; i++) {
      const id = String(10000 + i);
      const st = kinds[i % kinds.length];
      bigData.conversations.push({
        channel_id: id, parent_channel_id: String(9000 + (i % 20)), project: "proj-" + (i % 10), name: "thread-" + i,
        kind: "thread", provider: "claude", account: "work-max", model: "claude-opus-4-5", effort: "high",
        session: st === "idle" ? "stopped" : "live", status: st,
        waiting_since: "2026-12-02T09:10:00Z", working_since: "2026-12-02T09:48:00Z",
        turn_end_seen: "2026-12-02T09:10:00Z", activity_mtime: "2026-12-02T09:48:00Z",
        last_owner_activity_at: "2026-12-02T09:48:00Z", context_pct: 45, queue_position: null,
        stop_reason: null, whose_turn: st === "working" ? "agent" : "owner",
      });
    }
    const {context, page, errors} = await open(browser, {
      fileContent: JSON.stringify(bigData),
      selected: "10000",
      store: {AgentsPanel: {state: {collapsed: true}}},
    });

    const perf = await page.evaluate(() => {
      // Build 12,000 DOM elements inside the chat area (messages, spans, buttons, wrappers)
      const main = document.getElementById("main");
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 2000; i++) {
        const msg = document.createElement("div");
        msg.className = "messageListItem_p" + (i % 5);
        for (let j = 0; j < 5; j++) {
          const sp = document.createElement("span");
          sp.className = j === 0 ? "username_abc" : j === 1 ? "markup_def" : "part_" + j;
          sp.textContent = "w";
          msg.appendChild(sp);
        }
        frag.appendChild(msg);
      }
      main.appendChild(frag);
      const totalNodes = document.querySelectorAll("*").length;

      const baseEl = document.getElementById("ccdm-dots-base");
      const dynEl = document.getElementById("ccdm-dots");
      const cssBytes = (baseEl ? baseEl.textContent.length : 0) + (dynEl ? dynEl.textContent.length : 0);

      const measureRestyle = () => {
        // Warm-up
        main.classList.toggle("restyle-toggle");
        void main.offsetHeight;
        const runs = [];
        for (let k = 0; k < 7; k++) {
          const t0 = performance.now();
          main.classList.toggle("restyle-toggle");
          void main.offsetHeight;
          runs.push(performance.now() - t0);
        }
        runs.sort((a, b) => a - b);
        return runs[3]; // median
      };

      // Measure WITH dots stylesheets
      const withMs = measureRestyle();

      // Measure one rewrite (minute tick)
      const tRw0 = performance.now();
      window.__setNow(Date.now() + 65000);
      window.plugin.updateDotsStyle();
      void main.offsetHeight;
      const rewriteMs = performance.now() - tRw0;

      // Measure WITHOUT dots stylesheets
      baseEl.remove();
      dynEl.remove();
      const withoutMs = measureRestyle();

      const ratio = withoutMs > 0 ? withMs / withoutMs : 1;
      return {totalNodes, cssBytes, withoutMs: +withoutMs.toFixed(2), withMs: +withMs.toFixed(2), ratio: +ratio.toFixed(2), rewriteMs: +rewriteMs.toFixed(2)};
    });

    check(
      "W3b MF2 perf (" + perf.totalNodes + " nodes, 140 ids, " + perf.cssBytes + " B): restyle without=" + perf.withoutMs + "ms, with=" + perf.withMs + "ms, ratio=" + perf.ratio + " (<1.5), rewrite=" + perf.rewriteMs + "ms",
      perf.totalNodes >= 12000 && perf.ratio < 1.5,
      JSON.stringify(perf)
    );
    check("no page errors (W3b perf)", errors.length === 0, errors.join("; "));
    await context.close();
  }
}

function proxyMediaUrl(name) {
  return "https://media.discordapp.net/attachments/204/999/" + encodeURIComponent(name);
}

function buildWhereFixture() {
  const owner = {id: "u_owner", username: "owner", globalName: "Owner"};
  const agent = {id: "wh_1", username: "claude · opus-4-5", bot: true};
  const guest = {id: "u_guest_reviewer", username: "reviewer", globalName: "Reviewer"};
  const m204 = [
    {
      id: "10001", channel_id: "204", author: owner,
      timestamp: "2026-12-02T09:10:00Z",
      content: "Goal line 1: Build the Where was I card on top of MessageStore.\nGoal line 2: Group links and lazy-load media thumbnails.\nGoal line 3: Should be trimmed from the 2-line goal preview.",
      attachments: [], embeds: [],
    },
    {
      id: "10002", channel_id: "204", author: agent, webhookId: "wh_1",
      timestamp: "2026-12-02T09:18:00Z",
      content: "Opened draft PR https://github.com/acme/workflow/pull/412. Also preview deploy at https://demo.example.vercel.app/preview/v14 and curl check:\n```\ncurl -s https://docs.example.org/api/v2/status\n```\nRepeated PR link https://github.com/acme/workflow/pull/412",
      attachments: [
        {id: "a1", filename: "build-report.pdf", content_type: "application/pdf", url: "https://cdn.discordapp.com/attachments/204/1/build-report.pdf"},
        {id: "a2", filename: "card-layout.png", content_type: "image/png", url: "https://cdn.discordapp.com/attachments/204/2/card-layout.png", proxy_url: proxyMediaUrl("UI-Proxy.png")},
      ],
      embeds: [
        {url: "https://github.com/acme/workflow/issues/389", description: "Design spec: https://www.figma.com/file/abc123/where-card"},
      ],
    },
    {
      id: "10003", channel_id: "204", author: guest,
      timestamp: "2026-12-02T09:26:00Z",
      content: "Quick review from guest: check https://github.com/acme/workflow/issues/401 before merging!",
      attachments: [
        {id: "a3", filename: "demo-clip.mp4", content_type: "video/mp4", url: "https://cdn.discordapp.com/attachments/204/3/demo-clip.mp4", proxy_url: proxyMediaUrl("demo-clip.mp4")},
      ],
      embeds: [],
    },
    {
      id: "10004", channel_id: "204", author: owner,
      timestamp: "2026-12-02T09:35:00Z",
      content: "First recent ask: Make sure the card never calls fetchMessages automatically.",
      attachments: [], embeds: [],
    },
    {
      id: "10005", channel_id: "204", author: owner,
      timestamp: "2026-12-02T09:42:00Z",
      content: "Second recent ask: Also verify Escape closes it and notes show under the thread name.",
      attachments: [], embeds: [],
    },
    {
      id: "10006", channel_id: "204", author: agent, webhookId: "wh_1",
      timestamp: "2026-12-02T09:50:00Z",
      content: "Answer line 1: Implemented the floating Where was I card with zero auto-fetch.\nAnswer line 2: Notes persist in BdApi.Data and render under each thread row.\nAnswer line 3: Updated PR https://github.com/acme/workflow/pull/412 with final tests.\nAnswer line 4: This fourth line should not appear in the 3-line preview.",
      attachments: [
        {id: "a4", filename: "perf-chart.png", content_type: "image/png", url: "https://cdn.discordapp.com/attachments/204/4/perf-chart.png", proxy_url: proxyMediaUrl("Perf-Proxy.png")},
      ],
      embeds: [
        {title: "Artifact preview", url: "https://artifacts.example.com/artifacts/where-was-i-spec", thumbnail: {proxyURL: proxyMediaUrl("Embed-Thumb.png")}},
      ],
    },
  ];
  const m201 = [
    {
      id: "20001", channel_id: "201", author: owner,
      timestamp: "2026-12-02T07:30:00Z",
      content: "Investigate Stripe webhook 502 retry storm on billing-api.\nCapture idempotency keys and backoff trace.",
      attachments: [], embeds: [],
    },
    {
      id: "20002", channel_id: "201", author: agent, webhookId: "wh_2",
      timestamp: "2026-12-02T07:45:00Z",
      content: "Fixed duplicate charge handler in https://github.com/acme/billing-api/pull/88 and uploaded trace.",
      attachments: [
        {id: "b1", filename: "retry-trace.log", content_type: "text/plain", url: "https://cdn.discordapp.com/attachments/201/1/retry-trace.log"},
      ],
      embeds: [],
    },
  ];
  const older204 = [
    {
      id: "09901", channel_id: "204", author: owner,
      timestamp: "2026-12-02T08:05:00Z",
      content: "Original thread kickoff: Scope the W5 Where was I memory card.\nKeep everything read-only except per-thread notes.",
      attachments: [], embeds: [],
    },
    {
      id: "09902", channel_id: "204", author: agent, webhookId: "wh_1",
      timestamp: "2026-12-02T08:15:00Z",
      content: "Added archive spec https://demo.example.pages.dev/specs/w5-card",
      attachments: [
        {id: "o1", filename: "wireframe.png", content_type: "image/png", url: "https://cdn.discordapp.com/attachments/204/5/wireframe.png", proxy_url: proxyMediaUrl("Wireframe.png")},
      ],
      embeds: [],
    },
  ];
  return {messagesByChannel: {"204": m204, "201": m201}, olderPool: {"204": older204}};
}

async function whereWasICardW5(browser) {
  // ---- Part 1: Core card UI, author roles, notes persistence, links, media, jump, search, channel switch, Esc, layers, privacy spies ----
  {
    const fx = buildWhereFixture();
    const {context, page, errors} = await open(browser, {
      selected: "204",
      messagesByChannel: fx.messagesByChannel,
      olderPool: fx.olderPool,
      store: {AgentsPanel: {state: {collapsed: false, right: 28, y: 92}}},
    });

    // 1. Button on header strip; zero computes & zero fetchMessages before opening
    const beforeOpen = await page.evaluate(() => ({
      btn: document.querySelector(".ap-strip .ap-where-btn .ap-wb-txt") ? document.querySelector(".ap-strip .ap-where-btn .ap-wb-txt").textContent : null,
      tip: document.querySelector(".ap-strip .ap-where-btn") ? document.querySelector(".ap-strip .ap-where-btn").title : null,
      card: !!document.querySelector(".ap-where"),
      computes: window.plugin.whereComputes,
      fetches: window.__fetchCalls.length,
    }));
    check("W5 header bar: 'Where was I' button present on thread strip with plain tooltip; card closed, 0 computes, 0 fetches on boot",
      beforeOpen.btn === "Where was I" && beforeOpen.tip === "Your note, last messages, links and pictures for this thread" &&
      !beforeOpen.card && beforeOpen.computes === 0 && beforeOpen.fetches === 0,
      JSON.stringify(beforeOpen));

    // 2. While closed, MessageStore bursts cause 0 computes!
    await page.evaluate(() => {
      for (let i = 0; i < 4; i++) {
        window.__appendMessage("204", {
          id: String(10010 + i), channel_id: "204",
          author: {id: "wh_1", username: "claude · opus-4-5"}, webhookId: "wh_1",
          timestamp: "2026-12-02T09:51:0" + i + "Z",
          content: "Background burst " + i,
          attachments: [], embeds: [],
        });
      }
    });
    await page.waitForTimeout(600);
    const closedComp = await page.evaluate(() => window.plugin.whereComputes);
    check("W5 cost rule: MessageStore bursts while card is closed do 0 computes", closedComp === 0, closedComp);

    // Restore clean 6 messages on 204 before opening
    await page.evaluate(arr => window.__setMessages("204", arr), fx.messagesByChannel["204"]);

    // 3. Click 'Where was I' button -> opens single floating side card with 0 fetchMessages calls
    await page.locator(".ap-strip .ap-where-btn").click();
    await page.waitForTimeout(100);
    const opened = await page.evaluate(() => {
      const card = document.querySelector(".ap-where");
      if (!card) return null;
      const goal = card.querySelector(".ap-w-box .ap-w-text");
      const asked = [...card.querySelectorAll(".ap-w-qa-slot .ap-w-sec:nth-child(1) .ap-w-msg .ap-w-text")].map(n => n.textContent);
      const ans = card.querySelector(".ap-w-ans .ap-w-text");
      const guestTag = card.querySelector(".ap-w-guest .ap-w-guest-tag");
      const btnExpanded = document.querySelector(".ap-strip .ap-where-btn").getAttribute("aria-expanded");
      return {
        cards: document.querySelectorAll(".ap-where").length,
        btnExpanded,
        sub: card.querySelector(".ap-w-sub").textContent,
        goal: goal ? goal.textContent : null,
        asked,
        ans: ans ? ans.textContent : null,
        guestTag: guestTag ? guestTag.textContent : null,
        fetches: window.__fetchCalls.length,
      };
    });
    check("W5 open card: single floating .ap-where card opens with aria-expanded='true' and 0 automatic fetchMessages calls",
      opened && opened.cards === 1 && opened.btnExpanded === "true" && opened.fetches === 0 && opened.sub.includes("6 loaded"),
      JSON.stringify(opened));
    check("W5 Goal: shows first 2 lines of first message (trims 3rd line)",
      opened && opened.goal.includes("Goal line 1") && opened.goal.includes("Goal line 2") && !opened.goal.includes("Goal line 3"),
      JSON.stringify(opened && opened.goal));
    check("W5 Last I asked: shows last 2 owner messages by UserStore.getCurrentUser().id (excludes agent & guest)",
      opened && opened.asked.length === 2 && opened.asked[0].includes("First recent ask") && opened.asked[1].includes("Second recent ask"),
      JSON.stringify(opened && opened.asked));
    check("W5 Last answer: shows first 3 lines of last agent reply (webhookId) and trims 4th line",
      opened && opened.ans.includes("Answer line 1") && opened.ans.includes("Answer line 3") && !opened.ans.includes("Answer line 4"),
      JSON.stringify(opened && opened.ans));
    check("W5 Guests: non-owner non-webhook message clearly labelled 'Guest · Reviewer'",
      opened && opened.guestTag === "Guest · Reviewer", JSON.stringify(opened && opened.guestTag));

    // 4. Jump buttons: Last answer, Last I asked, and Guest message
    await page.evaluate(() => { window.__scrolledIds.length = 0; window.__nav.length = 0; });
    await page.locator('.ap-w-ans [data-wjmp="10006"]').click();
    const ansJump = await page.evaluate(() => ({scrolled: window.__scrolledIds.slice(), nav: window.__nav.slice()}));
    check("W5 Last answer Jump: scrolls to chat-messages-204-10006 and navigates to /channels/100/204/10006",
      ansJump.scrolled.includes("chat-messages-204-10006") && ansJump.nav.includes("/channels/100/204/10006"),
      JSON.stringify(ansJump));

    await page.evaluate(() => { window.__scrolledIds.length = 0; window.__nav.length = 0; });
    await page.locator('.ap-w-qa-slot [data-wjmp="10005"]').click();
    const askedJump = await page.evaluate(() => ({scrolled: window.__scrolledIds.slice(), nav: window.__nav.slice()}));
    check("W5 Last I asked Jump: scrolls to chat-messages-204-10005 and navigates to /channels/100/204/10005",
      askedJump.scrolled.includes("chat-messages-204-10005") && askedJump.nav.includes("/channels/100/204/10005"),
      JSON.stringify(askedJump));

    await page.evaluate(() => { window.__scrolledIds.length = 0; window.__nav.length = 0; });
    await page.locator('.ap-w-guest [data-wjmp="10003"]').click();
    const guestJump = await page.evaluate(() => ({scrolled: window.__scrolledIds.slice(), nav: window.__nav.slice()}));
    check("W5 Guest Jump: scrolls to chat-messages-204-10003 and navigates to /channels/100/204/10003",
      guestJump.scrolled.includes("chat-messages-204-10003") && guestJump.nav.includes("/channels/100/204/10003"),
      JSON.stringify(guestJump));

    // Layout: expanded Agents panel + open Where was I card have zero bounding-box overlap
    const cardRect = await rect(page, ".ap-where");
    const panelRect = await rect(page, ".ap-root");
    check("W5 layout: open .ap-where card avoids overlapping expanded Agents panel",
      cardRect && panelRect && !overlap(cardRect, panelRect), JSON.stringify({cardRect, panelRect}));

    // 5. My note: typing saves to BdApi.Data("AgentsPanel", "notes") and displays under thread name in Agents panel
    await page.locator(".ap-w-note-in").fill("Waiting on CI green before merge");
    await page.locator(".ap-w-note-in").blur();
    await page.waitForTimeout(80);
    const noteRes = await page.evaluate(() => ({
      saved: window.__store.AgentsPanel && window.__store.AgentsPanel.notes && window.__store.AgentsPanel.notes["204"],
      rowNote: document.querySelector('.ap-row[data-channel-id="204"] .ap-row-note')
        ? document.querySelector('.ap-row[data-channel-id="204"] .ap-row-note').textContent : null,
    }));
    check("W5 My note: saves in BdApi.Data('AgentsPanel','notes') and shows under thread name in Agents panel",
      noteRes.saved === "Waiting on CI green before merge" && noteRes.rowNote === "Waiting on CI green before merge",
      JSON.stringify(noteRes));

    // Clearing a note removes it from both Agents panel row and saved notes object, then restore for reload test
    await page.locator(".ap-w-note-in").fill("");
    await page.locator(".ap-w-note-in").blur();
    await page.waitForTimeout(80);
    const clearedNote = await page.evaluate(() => ({
      hasKey: Boolean(window.__store.AgentsPanel && window.__store.AgentsPanel.notes && ("204" in window.__store.AgentsPanel.notes)),
      rowNote: document.querySelector('.ap-row[data-channel-id="204"] .ap-row-note'),
    }));
    check("W5 My note clear: clearing note removes .ap-row-note and deletes thread key from saved notes",
      !clearedNote.hasKey && !clearedNote.rowNote, JSON.stringify(clearedNote));
    await page.locator(".ap-w-note-in").fill("Waiting on CI green before merge");
    await page.locator(".ap-w-note-in").blur();
    await page.waitForTimeout(80);

    // 6. Links shelf: extraction (content, code block, embeds, attachment), dedupe (newest msgId), 4 groups, label, plain <a target=_blank rel=noopener noreferrer>, guest tag
    const linksInfo = await page.evaluate(() => {
      const groups = [...document.querySelectorAll(".ap-wl-group")].map(g => ({
        key: g.getAttribute("data-lgroup"),
        head: g.querySelector(".ap-wl-ghead").textContent,
        rows: [...g.querySelectorAll(".ap-wl-row")].map(r => {
          const a = r.querySelector("a.ap-wl-link");
          const gt = r.querySelector(".ap-w-guest-tag");
          return {
            label: a.textContent,
            href: a.href,
            target: a.target,
            rel: a.rel,
            msgId: r.querySelector("[data-wjmp]").getAttribute("data-wjmp"),
            guest: gt ? gt.textContent : null,
          };
        }),
      }));
      return groups;
    });
    const byG = Object.fromEntries(linksInfo.map(g => [g.key, g.rows]));
    const pr412 = (byG.prs || []).filter(r => r.href.includes("/pull/412"));
    check("W5 Links groups: all 4 buckets present (prs, pages, files, other)",
      Boolean(byG.prs && byG.pages && byG.files && byG.other), JSON.stringify(linksInfo.map(g => g.key)));
    check("W5 Links dedupe & newest-first: PR #412 appears once with newest msgId=10006 (not 10002)",
      pr412.length === 1 && pr412[0].msgId === "10006" && byG.prs[0].href.includes("/pull/412"),
      JSON.stringify(byG.prs));
    check("W5 Links extraction: captures code-block URL (docs.example.org), embed URLs (issues/389, figma, artifacts.example.com), and file attachment (build-report.pdf)",
      (byG.other || []).some(r => r.href.includes("docs.example.org/api/v2/status")) &&
      (byG.prs || []).some(r => r.href.includes("issues/389")) &&
      (byG.pages || []).some(r => r.href.includes("figma.com")) &&
      (byG.pages || []).some(r => r.href.includes("artifacts.example.com")) &&
      (byG.files || []).some(r => r.label.includes("build-report.pdf")),
      JSON.stringify(linksInfo));
    check("W5 Links guest tag & plain external <a>: guest issue #401 tagged 'Guest · Reviewer'; every link uses target='_blank' rel='noopener noreferrer'",
      (byG.prs || []).some(r => r.href.includes("issues/401") && r.guest === "Guest · Reviewer") &&
      linksInfo.every(g => g.rows.every(r => r.target === "_blank" && r.rel === "noopener noreferrer")),
      JSON.stringify(byG.prs));
    check("W5 Links labels & trailing-punct strip: PR #412 strips trailing '.', labels show last path part + host",
      pr412.length === 1 && pr412[0].href === "https://github.com/acme/workflow/pull/412" &&
      pr412[0].label === "workflow pull/412 · github.com" &&
      (byG.pages || []).some(r => r.label === "v14 · demo.example.vercel.app") &&
      (byG.other || []).some(r => r.label === "status · docs.example.org"),
      JSON.stringify({pr412, pages: byG.pages, other: byG.other}));

    // 7. Link Copy & Jump buttons
    await page.evaluate(() => { window.__clip.length = 0; window.__nav.length = 0; window.__toasts.length = 0; });
    await page.locator('.ap-wl-row [data-wcopy*="pull/412"]').click();
    await page.locator('.ap-wl-group[data-lgroup="files"] [data-wjmp="10002"]').click();
    const linkActs = await page.evaluate(() => ({clip: window.__clip.slice(), nav: window.__nav.slice(), toasts: window.__toasts.slice()}));
    check("W5 Links Copy & Jump: copies exact URL with 'Link copied' toast and jumps to link's message",
      linkActs.clip[0] === "https://github.com/acme/workflow/pull/412" &&
      linkActs.toasts.some(t => t.text === "Link copied") &&
      linkActs.nav.includes("/channels/100/204/10002"),
      JSON.stringify(linkActs));

    // 8. Links search filter
    await page.locator(".ap-w-search").fill("figma");
    await page.waitForTimeout(80);
    const filteredCount = await page.locator(".ap-wl-row").count();
    await page.locator(".ap-w-search").fill("");
    await page.waitForTimeout(80);
    const restoredCount = await page.locator(".ap-wl-row").count();
    check("W5 Links search: filtering by 'figma' narrows to 1 row; clearing restores all 8 rows",
      filteredCount === 1 && restoredCount === 8, JSON.stringify({filteredCount, restoredCount}));

    // 9. Media shelf: media.discordapp.net proxy URLs with ?format=webp&width=160&height=120, loading="lazy", video play badge, click jumps to message (no custom viewer/modal!)
    const mediaInfo = await page.evaluate(() => [...document.querySelectorAll(".ap-wm-tile")].map(t => ({
      msgId: t.getAttribute("data-wm-msg"),
      src: t.querySelector("img") ? t.querySelector("img").src : null,
      loading: t.querySelector("img") ? t.querySelector("img").getAttribute("loading") : null,
      hasPlay: !!t.querySelector(".ap-wm-play"),
    })));
    check("W5 Media shelf: renders 4 thumbnails (media.discordapp.net webp 160x120 proxy URLs, loading='lazy', video play badge on mp4)",
      mediaInfo.length === 4 &&
      mediaInfo.every(m => m.loading === "lazy" && m.src && m.src.includes("format=webp") && m.src.includes("width=160") && m.src.includes("height=120")) &&
      mediaInfo.some(m => m.msgId === "10002" && m.src.includes("UI-Proxy.png")) &&
      mediaInfo.some(m => m.msgId === "10003" && m.hasPlay && m.src.includes("demo-clip.mp4")),
      JSON.stringify(mediaInfo));

    await page.evaluate(() => { window.__scrolledIds.length = 0; window.__nav.length = 0; });
    await page.locator('.ap-wm-tile[data-wm-msg="10003"]').click();
    const mediaJump = await page.evaluate(() => ({
      scrolled: window.__scrolledIds.slice(),
      nav: window.__nav.slice(),
      modals: document.querySelectorAll('#modal-layer-container > *').length,
    }));
    check("W5 Media click: jumps to message 10003 and opens NO custom viewer/modal",
      mediaJump.scrolled.includes("chat-messages-204-10003") && mediaJump.nav.includes("/channels/100/204/10003") && mediaJump.modals === 0,
      JSON.stringify(mediaJump));

    // 10. Load older (user-triggered): calls fetchMessages({channelId:"204", before:"10001", limit:100}), updates Goal/Links/Media, reaches 'All loaded'
    await page.locator('[data-wact="load-older"]').click();
    await page.waitForTimeout(160);
    const afterLoad = await page.evaluate(() => ({
      calls: window.__fetchCalls.slice(),
      sub: document.querySelector(".ap-w-sub").textContent,
      goal: document.querySelector(".ap-w-box .ap-w-text").textContent,
      btnText: document.querySelector('[data-wact="load-older"]').textContent,
      btnDisabled: document.querySelector('[data-wact="load-older"]').disabled,
      hasSpecLink: !![...document.querySelectorAll("a.ap-wl-link")].find(a => a.href.includes("demo.example.pages.dev")),
      mediaCount: document.querySelectorAll(".ap-wm-tile").length,
    }));
    check("W5 Load older: user click calls fetchMessages with before='10001', prepends 2 older msgs, updates Goal/Links/Media, stops at 'All loaded'",
      afterLoad.calls.length >= 1 && afterLoad.calls[0].channelId === "204" && afterLoad.calls[0].before === "10001" &&
      afterLoad.sub.includes("8 loaded") && afterLoad.goal.includes("Original thread kickoff") &&
      afterLoad.hasSpecLink && afterLoad.mediaCount === 5 && afterLoad.btnText === "All loaded" && afterLoad.btnDisabled,
      JSON.stringify(afterLoad));

    // 11. Throttle test while open: 5 rapid MessageStore bursts trigger at most 1-2 recomputes (500 ms throttle)
    const cBefore = await page.evaluate(() => window.plugin.whereComputes);
    await page.evaluate(() => {
      for (let i = 0; i < 5; i++) {
        window.__appendMessage("204", {
          id: String(10020 + i), channel_id: "204",
          author: {id: "wh_1", username: "claude · opus-4-5"}, webhookId: "wh_1",
          timestamp: "2026-12-02T09:55:0" + i + "Z",
          content: "Rapid update " + i,
          attachments: [], embeds: [],
        });
      }
    });
    await page.waitForTimeout(120);
    const cMid = await page.evaluate(() => window.plugin.whereComputes);
    await page.waitForTimeout(550);
    const cAfter = await page.evaluate(() => window.plugin.whereComputes);
    check("W5 MessageStore throttle: 5 rapid messages while open batch into <= 2 recomputes instead of 5",
      (cAfter - cBefore) >= 1 && (cAfter - cBefore) <= 2, JSON.stringify({cBefore, cMid, cAfter}));

    // 12. Card follows channel switch (204 -> 201), resets focused search input, and hides button on project channel (301)
    await page.locator(".ap-w-search").fill("github");
    await page.evaluate(() => window.__selectChannel("201"));
    await page.waitForTimeout(120);
    const on201 = await page.evaluate(() => ({
      sub: document.querySelector(".ap-w-sub").textContent,
      goal: document.querySelector(".ap-w-box .ap-w-text").textContent,
      noteVal: document.querySelector(".ap-w-note-in").value,
      searchVal: document.querySelector(".ap-w-search").value,
      hasBillingPr: !![...document.querySelectorAll("a.ap-wl-link")].find(a => a.href.includes("billing-api/pull/88")),
    }));
    check("W5 channel switch: open card follows 204 -> 201 with its own Goal, empty note, cleared search box, and PR #88 link",
      on201.sub.includes("stripe-webhook-retry") && on201.goal.includes("Stripe webhook 502") && on201.noteVal === "" && on201.searchVal === "" && on201.hasBillingPr,
      JSON.stringify(on201));

    // Switch to project channel 301 -> header strip shows only context %, NO 'Where was I' button
    await page.evaluate(() => window.__selectChannel("301"));
    await page.waitForTimeout(100);
    const on301Btn = await page.evaluate(() => !!document.querySelector(".ap-strip .ap-where-btn"));
    check("W5 project channel 301: header strip keeps context-only design (no 'Where was I' button)", on301Btn === false);
    await page.evaluate(() => window.__selectChannel("204"));
    await page.waitForTimeout(100);

    // 13. Hides under Discord User Settings layer & image modal, returns when dismissed
    await page.evaluate(() => window.__openSettingsLayer(true));
    await page.waitForTimeout(80);
    const hidSettings = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-where")).display === "none");
    await page.evaluate(() => window.__openSettingsLayer(false));
    await page.waitForTimeout(80);
    const showSettings = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-where")).display !== "none");
    await page.evaluate(() => window.__openImageModal(true));
    await page.waitForTimeout(80);
    const hidModal = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-where")).display === "none");
    await page.evaluate(() => window.__openImageModal(false));
    await page.waitForTimeout(80);
    const showModal = await page.evaluate(() => getComputedStyle(document.querySelector(".ap-where")).display !== "none");
    check("W5 layers/modals: card hides under User Settings and image modal, and returns when closed",
      hidSettings && showSettings && hidModal && showModal, JSON.stringify({hidSettings, showSettings, hidModal, showModal}));

    // 14. Escape, toggle button, and close (x) button all close the card cleanly; empty thread shows calm empty states
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
    const closedByEsc = await page.evaluate(() => ({
      card: !!document.querySelector(".ap-where"),
      expanded: document.querySelector(".ap-strip .ap-where-btn").getAttribute("aria-expanded"),
    }));
    check("W5 Escape key: closes Where was I card and resets button aria-expanded='false'",
      !closedByEsc.card && closedByEsc.expanded === "false", JSON.stringify(closedByEsc));

    // Toggle open & closed via strip button, then open & closed via x button
    await page.locator(".ap-strip .ap-where-btn").click();
    const reopened = await page.evaluate(() => !!document.querySelector(".ap-where"));
    await page.locator(".ap-strip .ap-where-btn").click();
    const toggledClosed = await page.evaluate(() => !document.querySelector(".ap-where"));
    await page.locator(".ap-strip .ap-where-btn").click();
    await page.locator(".ap-where .ap-w-x").click();
    const closedByX = await page.evaluate(() => !document.querySelector(".ap-where"));
    check("W5 open/close controls: strip button toggles open/closed and × button closes card",
      reopened && toggledClosed && closedByX, JSON.stringify({reopened, toggledClosed, closedByX}));

    // Empty thread (212 has 0 loaded messages) -> calm empty states + disabled 'Load older'
    await page.evaluate(() => window.__selectChannel("212"));
    await page.waitForTimeout(80);
    await page.locator(".ap-strip .ap-where-btn").click();
    await page.waitForTimeout(80);
    const emptyState = await page.evaluate(() => ({
      sub: document.querySelector(".ap-w-sub").textContent,
      empties: [...document.querySelectorAll(".ap-where .ap-w-empty")].map(n => n.textContent),
      loadDisabled: document.querySelector('[data-wact="load-older"]').disabled,
    }));
    check("W5 empty thread (212): shows calm empty placeholders for Goal/Asked/Answer/Links/Media and disables 'Load older'",
      emptyState.sub.includes("0 loaded") && emptyState.empties.length === 5 && emptyState.loadDisabled,
      JSON.stringify(emptyState));

    // Hidden window guard: MessageStore updates while document.hidden do 0 computes
    await page.evaluate(() => window.__selectChannel("204"));
    await page.waitForTimeout(80);
    const compBeforeHidden = await page.evaluate(() => window.plugin.whereComputes);
    await page.evaluate(() => {
      window.__setHidden(true);
      window.__appendMessage("204", {
        id: "10099", channel_id: "204", author: {id: "wh_1", username: "claude · opus-4-5"}, webhookId: "wh_1",
        timestamp: "2026-12-02T09:59:00Z", content: "Hidden message", attachments: [], embeds: [],
      });
    });
    await page.waitForTimeout(600);
    const compDuringHidden = await page.evaluate(() => window.plugin.whereComputes);
    await page.evaluate(() => window.__setHidden(false));
    check("W5 hidden window: MessageStore updates while document.hidden do 0 card recomputes",
      compDuringHidden === compBeforeHidden, JSON.stringify({compBeforeHidden, compDuringHidden}));
    await page.keyboard.press("Escape");

    // 15. Privacy & safety spies: 0 fs writes, BdApi.Data.save ONLY writes config keys (state/chips/notes) with ZERO message text, 0 sendMessage/Enter
    const spies = await page.evaluate(() => {
      const badKeys = window.__dataSaves.filter(s => s.plugin === "AgentsPanel" && !["state", "chips", "notes"].includes(s.key));
      const allSavedJson = JSON.stringify(window.__dataSaves);
      const leakedMsg = allSavedJson.includes("Goal line 1") || allSavedJson.includes("Answer line 1") ||
        allSavedJson.includes("Stripe webhook") || allSavedJson.includes("pull/412") || allSavedJson.includes("Reviewer");
      return {
        fsWrites: window.__fsWrites.length,
        badKeys,
        leakedMsg,
        sendCalls: window.__sendMessageCalls.length,
        enterSends: window.__sends,
        savedNotes: window.__store.AgentsPanel.notes,
      };
    });
    check("W5 privacy spy (fs): 0 filesystem writes made by plugin", spies.fsWrites === 0, JSON.stringify(spies));
    check("W5 privacy spy (BdApi.Data): only config keys (state/chips/notes) saved and ZERO message text or URLs persisted",
      spies.badKeys.length === 0 && !spies.leakedMsg, JSON.stringify(spies));
    check("W5 safety spy (never sends): 0 sendMessage calls and 0 Enter sends",
      spies.sendCalls === 0 && spies.enterSends === 0, JSON.stringify(spies));

    // 16. stop() cleans up open card, listeners, and intervals
    await page.locator(".ap-strip .ap-where-btn").click();
    await page.evaluate(() => window.plugin.stop());
    const afterStop = await page.evaluate(() => ({
      card: !!document.querySelector(".ap-where"),
      listeners: window.__listenerCount(),
      intervals: window.__activeIntervals.size,
    }));
    check("W5 stop(): removes .ap-where card and leaves 0 store listeners and 0 intervals",
      !afterStop.card && afterStop.listeners === 0 && afterStop.intervals === 0, JSON.stringify(afterStop));

    check("no page errors (W5 core)", errors.length === 0, errors.join("; "));
    await context.close();

    // 17. Reload persistence check: saved note persists into a fresh session and renders in panel + card
    const reload = await open(browser, {
      selected: "204",
      messagesByChannel: fx.messagesByChannel,
      store: {AgentsPanel: {state: {collapsed: false}, notes: spies.savedNotes}},
    });
    await reload.page.locator(".ap-strip .ap-where-btn").click();
    const persisted = await reload.page.evaluate(() => ({
      rowNote: document.querySelector('.ap-row[data-channel-id="204"] .ap-row-note')
        ? document.querySelector('.ap-row[data-channel-id="204"] .ap-row-note').textContent : null,
      inputVal: document.querySelector(".ap-w-note-in").value,
    }));
    check("W5 note persistence: saved note restores on reload in both Agents panel row and Where was I input",
      persisted.rowNote === "Waiting on CI green before merge" && persisted.inputVal === "Waiting on CI green before merge",
      JSON.stringify(persisted));
    check("no page errors (W5 reload persistence)", reload.errors.length === 0, reload.errors.join("; "));
    await reload.context.close();
  }

  // ---- Part 2: Caps (200 links + Show more, 60 media + Show more) and 500-message Load older hard cap ----
  {
    const owner = {id: "u_owner", username: "owner"};
    const agent = {id: "wh_1", username: "claude · opus-4-5"};
    const bigMsgs = [];
    // 230 unique links & 72 unique media thumbnails across 80 initial messages
    for (let i = 0; i < 80; i++) {
      const links = [
        "https://docs.example.org/page-" + (i * 3),
        "https://docs.example.org/page-" + (i * 3 + 1),
        "https://docs.example.org/page-" + (i * 3 + 2),
      ].join(" ");
      const atts = i < 72 ? [{
        id: "img" + i, filename: "shot-" + i + ".png", content_type: "image/png",
        proxy_url: proxyMediaUrl("M" + i + ".png"),
        url: "https://cdn.discordapp.com/attachments/204/cap/M" + i + ".png",
      }] : [];
      bigMsgs.push({
        id: String(50000 + i), channel_id: "204", author: i % 2 === 0 ? owner : agent,
        webhookId: i % 2 === 1 ? "wh_1" : undefined,
        timestamp: "2026-12-02T09:00:00Z",
        content: "Batch " + i + " " + links,
        attachments: atts, embeds: [],
      });
    }
    // Pool of 520 older messages -> loading older MUST stop at 500 total!
    const hugePool = [];
    for (let i = 0; i < 520; i++) {
      hugePool.push({
        id: String(40000 + i), channel_id: "204", author: owner,
        timestamp: "2026-12-01T10:00:00Z",
        content: "Older history message " + i,
        attachments: [], embeds: [],
      });
    }
    const {context, page, errors} = await open(browser, {
      selected: "204",
      messagesByChannel: {"204": bigMsgs},
      olderPool: {"204": hugePool},
      store: {AgentsPanel: {state: {collapsed: true}}},
    });
    await page.locator(".ap-strip .ap-where-btn").click();
    await page.waitForTimeout(140);

    const caps = await page.evaluate(() => ({
      linkRows: document.querySelectorAll(".ap-wl-row").length,
      linkMore: document.querySelector('[data-wmore="links"]') ? document.querySelector('[data-wmore="links"]').textContent : null,
      mediaTiles: document.querySelectorAll(".ap-wm-tile").length,
      mediaMore: document.querySelector('[data-wmore="media"]') ? document.querySelector('[data-wmore="media"]').textContent : null,
    }));
    check("W5 link cap: renders 200 links initially with 'Show more (40 remaining)' button",
      caps.linkRows === 200 && caps.linkMore === "Show more (40 remaining)", JSON.stringify(caps));
    check("W5 media cap: renders 60 media tiles initially with 'Show more (12 remaining)' button",
      caps.mediaTiles === 60 && caps.mediaMore === "Show more (12 remaining)", JSON.stringify(caps));

    await page.locator('[data-wmore="links"]').click();
    await page.locator('[data-wmore="media"]').click();
    await page.waitForTimeout(100);
    const expanded = await page.evaluate(() => ({
      linkRows: document.querySelectorAll(".ap-wl-row").length,
      mediaTiles: document.querySelectorAll(".ap-wm-tile").length,
    }));
    check("W5 Show more: reveals remaining links (240) and media (72)",
      expanded.linkRows === 240 && expanded.mediaTiles === 72, JSON.stringify(expanded));

    // Click 'Load older' -> should stop strictly at 500 loaded messages (never fetching beyond 500)!
    await page.locator('[data-wact="load-older"]').click();
    await page.waitForTimeout(240);
    const loadCap = await page.evaluate(() => ({
      sub: document.querySelector(".ap-w-sub").textContent,
      btnText: document.querySelector('[data-wact="load-older"]').textContent,
      btnDisabled: document.querySelector('[data-wact="load-older"]').disabled,
      calls: window.__fetchCalls.slice(),
    }));
    check("W5/W6 Load older 500 cap: stops at exactly 500 loaded messages with '500 loaded (most)' disabled button and last limit=20",
      loadCap.sub.includes("500 loaded") && loadCap.btnText === "500 loaded (most)" && loadCap.btnDisabled &&
      loadCap.calls.length === 5 && loadCap.calls[4].limit === 20,
      JSON.stringify(loadCap));

    check("no page errors (W5 caps & 500 limit)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // ---- Part 3: Coexistence with PinnedChannels + ChannelPanes + expanded AgentsPanel, and non-CCDM #general ----
  {
    const fx = buildWhereFixture();
    const pinsState = {
      version: 2,
      pins: [
        {id: "201", guildId: "100", type: 11, name: "stripe-webhook-retry", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "STRP"},
        {id: "204", guildId: "100", type: 11, name: "agents-panel", parentName: "workflow", guildName: "Acme Workspace", recipients: [], short: "AGT"},
      ],
      groups: [],
    };
    const {context, page, errors} = await open(browser, {
      viewport: {width: 1480, height: 860},
      withPins: true,
      bootPinsFirst: true,
      pane: true,
      selected: "204",
      messagesByChannel: fx.messagesByChannel,
      store: {PinnedChannels: {state: pinsState}, AgentsPanel: {state: {collapsed: false, right: 280, y: 90}}},
      wait: 300,
    });
    await page.locator(".ap-strip .ap-where-btn").click();
    await page.waitForTimeout(140);
    const rects = await page.evaluate(() => {
      const r = s => { const n = document.querySelector(s); if (!n) return null; const b = n.getBoundingClientRect(); return {x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height)}; };
      return {where: r(".ap-where"), panel: r(".ap-root"), pane: r(".cp-root"), strip: r(".ap-strip"), pins: r(".pc-root")};
    });
    check("W5 coexistence: .ap-where does not overlap expanded Agents panel or ChannelPanes side pane",
      rects.where && rects.panel && rects.pane && !overlap(rects.where, rects.panel) && !overlap(rects.where, rects.pane),
      JSON.stringify(rects));
    check("W5 coexistence: header strip with 'Where was I' button does not overlap PinnedChannels chips",
      rects.strip && rects.pins && !overlap(rects.strip, rects.pins), JSON.stringify(rects));

    // Switch to non-CCDM #general (999) -> strip removes cleanly, card stays valid showing channel 999
    await page.evaluate(() => window.__selectChannel("999"));
    await page.waitForTimeout(100);
    const onGen = await page.evaluate(() => ({
      strip: !!document.querySelector(".ap-strip"),
      sub: document.querySelector(".ap-w-sub") ? document.querySelector(".ap-w-sub").textContent : null,
    }));
    check("W5 non-CCDM #general: header strip hides while open card follows cleanly showing 'general · 0 loaded'",
      !onGen.strip && onGen.sub && onGen.sub.includes("general") && onGen.sub.includes("0 loaded"), JSON.stringify(onGen));

    check("no page errors (W5 coexistence)", errors.length === 0, errors.join("; "));
    await context.close();
  }
}

async function finalFixesW6(browser) {
  // ---- Part 1: First-install defaults + Status dots switch ----
  {
    const {context, page, errors} = await open(browser, {selected: "204"});
    const defs = await page.evaluate(() => ({
      showStrip: window.plugin.state.showStrip,
      showBadge: window.plugin.state.showBadge,
      showDots: window.plugin.state.showDots,
      showAlerts: window.plugin.state.showAlerts,
      showCommandBar: window.plugin.state.showCommandBar,
      cmdCollapsed: window.plugin.chipsData.collapsed,
      chipCount: document.querySelectorAll(".ap-cb-chip").length,
      toggleExists: !!document.querySelector('[data-cb="toggle"]'),
      hasDotsStyle: !!document.getElementById("ccdm-dots"),
    }));
    check("W6 defaults: Alerts OFF, Status dots ON, Header bar ON, Count badge ON, Command bar ON & collapsed to '...'",
      defs.showStrip === true && defs.showBadge === true && defs.showDots === true && defs.showAlerts === false &&
      defs.showCommandBar === true && defs.cmdCollapsed === true && defs.chipCount === 0 && defs.toggleExists && defs.hasDotsStyle,
      JSON.stringify(defs));

    // Toggle Status dots OFF in panel footer -> removes #ccdm-dots and #ccdm-dots-base; toggle ON restores
    await page.locator('[data-act="collapse"]').click();
    await page.locator('[data-act="toggle-dots"]').click();
    const dotsOff = await page.evaluate(() => ({
      saved: window.__store.AgentsPanel.state.showDots,
      base: !!document.getElementById("ccdm-dots-base"),
      dyn: !!document.getElementById("ccdm-dots"),
    }));
    await page.locator('[data-act="toggle-dots"]').click();
    const dotsOn = await page.evaluate(() => ({
      saved: window.__store.AgentsPanel.state.showDots,
      base: !!document.getElementById("ccdm-dots-base"),
      dyn: !!document.getElementById("ccdm-dots"),
    }));
    check("W6 Status dots switch: toggling OFF removes dot stylesheets and saves false; toggling ON restores them",
      dotsOff.saved === false && !dotsOff.base && !dotsOff.dyn && dotsOn.saved === true && dotsOn.base && dotsOn.dyn,
      JSON.stringify({dotsOff, dotsOn}));

    check("no page errors (W6 defaults & dots toggle)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // ---- Part 2: Findings 2, 3, 4, 5, 6 + note cap/debounce + tile reuse + bidi/discord links + wording ----
  {
    const owner = {id: "u_owner", username: "owner", globalName: "Owner"};
    const agent = {id: "wh_1", username: "claude · opus-4-5", bot: true};
    const msgs = [
      {
        id: "30001", channel_id: "204", author: owner, timestamp: "2026-12-02T09:10:00Z",
        content: "Middle message loaded first.\nLine 2 of middle message.",
        attachments: [], embeds: [],
      },
      {
        id: "30002", channel_id: "204", author: agent, webhookId: "wh_1", timestamp: "2026-12-02T09:20:00Z",
        content: "See thread https://discord.com/channels/100/201/777 and bidi link https://docs.example.org/file-\u202Etxt",
        attachments: [
          // Proxy video -> gets ?format=webp&width=160&height=120
          {id: "v1", filename: "walkthrough.mp4", content_type: "video/mp4",
            url: "https://cdn.discordapp.com/attachments/204/1/walkthrough.mp4",
            proxy_url: "https://media.discordapp.net/attachments/204/1/walkthrough.mp4"},
          // Non-proxy video -> plain play tile (no <img>!)
          {id: "v2", filename: "raw-capture.mp4", content_type: "video/mp4",
            url: "https://cdn.discordapp.com/attachments/204/2/raw-capture.mp4"},
          // Non-https media -> MUST be rejected!
          {id: "bad1", filename: "insecure.png", content_type: "image/png",
            url: "http://example.org/insecure.png"},
          {id: "bad2", filename: "xss.png", content_type: "image/png",
            url: "javascript:alert(1)"},
        ],
        embeds: [],
      },
      {
        id: "30003", channel_id: "204", author: owner, timestamp: "2026-12-02T09:30:00Z",
        content: "Present ask before loading older history.",
        attachments: [], embeds: [],
      },
      {
        id: "30004", channel_id: "204", author: agent, webhookId: "wh_1", timestamp: "2026-12-02T09:35:00Z",
        content: "Present answer before loading older history.",
        attachments: [], embeds: [],
      },
    ];
    const olderEvict = [
      {
        id: "29001", channel_id: "204", author: owner, timestamp: "2026-12-02T08:00:00Z",
        content: "True kickoff goal at start of thread.\nBuild the final review fixes.",
        attachments: [], embeds: [],
      },
      {
        id: "29002", channel_id: "204", author: agent, webhookId: "wh_1", timestamp: "2026-12-02T08:10:00Z",
        content: "Old middle reply https://github.com/acme/workflow/pull/99",
        attachments: [], embeds: [],
      },
    ];

    const {context, page, errors} = await open(browser, {
      selected: "204",
      messagesByChannel: {"204": msgs},
      messagesMeta: {"204": {hasMoreBefore: true, hasMoreAfter: false}},
      olderPool: {"204": olderEvict},
      evictOnFetch: true,
      store: {AgentsPanel: {state: {collapsed: false, showAlerts: true, right: 28, y: 92}}},
    });

    await page.locator(".ap-strip .ap-where-btn").click();
    await page.waitForTimeout(120);

    // Finding 3: z-index below Discord popout layer (~100) + toast offset below card header when open
    const fin205 = JSON.parse(FIXTURE_RAW);
    fin205.conversations.find(c => c.channel_id === "205").status = "your-turn";
    await page.evaluate(raw => { window.__setFile(raw, 2000); window.plugin.tick(); }, JSON.stringify(fin205));
    const f3 = await page.evaluate(() => {
      const w = document.querySelector(".ap-where");
      const t = document.querySelector(".ap-toasts");
      const wh = w.querySelector(".ap-w-head").getBoundingClientRect();
      const tr = t.getBoundingClientRect();
      return {
        whereZ: Number(getComputedStyle(w).zIndex),
        toastOffsetCls: t.classList.contains("ap-toasts-below-where"),
        headBottom: Math.round(wh.bottom),
        toastTop: Math.round(tr.top),
      };
    });
    check("W6 Finding 3: card z-index is <= 100 (below Discord popouts) and alert toast sits below card header",
      f3.whereZ > 0 && f3.whereZ <= 100 && f3.toastOffsetCls && f3.toastTop >= f3.headBottom,
      JSON.stringify(f3));

    // Finding 4: hasMoreBefore=true -> labelled 'Earliest loaded message' with hint to press Load older
    const f4 = await page.evaluate(() => ({
      lbl: document.querySelector(".ap-where .ap-w-sec .ap-w-lbl").textContent,
      hint: document.querySelector(".ap-where .ap-w-hint") ? document.querySelector(".ap-where .ap-w-hint").textContent : "",
      showBtns: [...document.querySelectorAll(".ap-where .ap-w-jmp")].map(b => b.textContent),
    }));
    check("W6 Finding 4 & wording: hasMoreBefore=true labels section 'Earliest loaded message' with Load older hint; buttons say 'Show message'",
      f4.lbl === "Earliest loaded message" && f4.hint.includes("Load older") &&
      f4.showBtns.length > 0 && f4.showBtns.every(t => t === "Show message"),
      JSON.stringify(f4));

    // Finding 5: proxy video gets webp 160x120 still frame; non-proxy video renders plain play tile (no <img>); http/javascript rejected!
    const f5 = await page.evaluate(() => [...document.querySelectorAll(".ap-wm-tile")].map(t => ({
      plain: t.classList.contains("ap-wm-tile-plain"),
      imgSrc: t.querySelector("img") ? t.querySelector("img").src : null,
      play: !!(t.querySelector(".ap-wm-play") || t.querySelector(".ap-wm-play-center")),
      fname: t.querySelector(".ap-wm-fname") ? t.querySelector(".ap-wm-fname").textContent : null,
    })));
    check("W6 Finding 5: proxy video uses ?format=webp&width=160&height=120, non-proxy video uses plain play tile (no <img>), non-https rejected",
      f5.length === 2 &&
      f5.some(x => !x.plain && x.play && x.imgSrc && x.imgSrc.includes("format=webp") && x.imgSrc.includes("width=160") && x.imgSrc.includes("height=120")) &&
      f5.some(x => x.plain && x.play && x.imgSrc === null && x.fname === "raw-capture.mp4"),
      JSON.stringify(f5));

    // Nice-to-fix: card refresh reuses exact same DOM <img> element across live progress edits (zero flicker!)
    const tileReused = await page.evaluate(() => {
      window.__firstImgRef = document.querySelector(".ap-wm-tile img");
      window.__editMessage("204", "30004", {
        content: "Present answer edited live.",
        editedTimestamp: "2026-12-02T09:36:00Z",
      });
      return true;
    });
    await page.waitForTimeout(560);
    const sameImg = await page.evaluate(() => document.querySelector(".ap-wm-tile img") === window.__firstImgRef);
    check("W6 tile reuse: live agent progress edit reuses existing media <img> DOM node (no thumbnail flicker)",
      tileReused && sameImg);

    // Nice-to-fix: bidi control chars stripped from link labels, and discord.com/channels/... link routes in-app
    const linkNice = await page.evaluate(() => {
      const links = [...document.querySelectorAll("a.ap-wl-link")].map(a => ({href: a.href, text: a.textContent, path: a.getAttribute("data-discord-path")}));
      window.__nav.length = 0;
      const dLink = document.querySelector('a.ap-wl-link[data-discord-path]');
      let prevented = false;
      if (dLink) {
        const ev = new MouseEvent("click", {bubbles: true, cancelable: true});
        dLink.dispatchEvent(ev);
        prevented = ev.defaultPrevented;
      }
      return {links, prevented, nav: window.__nav.slice()};
    });
    check("W6 link hygiene: bidi control chars stripped from labels; discord.com/channels/... link routes in-app",
      linkNice.links.some(l => l.href.includes("docs.example.org") && !/[\u202A-\u202E\u2066-\u2069]/.test(l.text)) &&
      linkNice.prevented && linkNice.nav.includes("/channels/100/201/777"),
      JSON.stringify(linkNice));
    // Return to channel 204 after testing in-app navigation to channel 201
    await page.evaluate(() => window.__selectChannel("204"));
    await page.waitForTimeout(80);

    // Nice-to-fix: note capped at 200 chars & typing does NOT rebuild panel on every keystroke (only after 400 ms or blur)
    const notePr0 = await page.evaluate(() => window.plugin.panelRenders);
    const longNote = "x".repeat(250);
    await page.locator(".ap-w-note-in").focus();
    await page.evaluate(val => {
      const inp = document.querySelector(".ap-w-note-in");
      inp.value = val;
      inp.dispatchEvent(new Event("input", {bubbles: true}));
    }, longNote);
    const notePrImmediate = await page.evaluate(() => ({
      renders: window.plugin.panelRenders,
      maxLen: document.querySelector(".ap-w-note-in").maxLength,
      storedLen: (window.plugin.notes["204"] || "").length,
    }));
    await page.locator(".ap-w-note-in").blur();
    await page.waitForTimeout(80);
    const notePrAfterBlur = await page.evaluate(() => ({
      renders: window.plugin.panelRenders,
      savedLen: (window.__store.AgentsPanel.notes["204"] || "").length,
    }));
    check("W6 note cap & debounce: capped at 200 chars, 0 immediate panel rebuilds on keystroke, saves & renders on blur",
      notePrImmediate.maxLen === 200 && notePrImmediate.storedLen === 200 && notePrImmediate.renders === notePr0 &&
      notePrAfterBlur.savedLen === 200 && notePrAfterBlur.renders === notePr0 + 1,
      JSON.stringify({notePr0, notePrImmediate, notePrAfterBlur}));

    // Finding 6: Esc while focus is in Discord's composer (#main-box) does NOT close card & does NOT call preventDefault!
    const escComposer = await page.evaluate(() => {
      const box = document.getElementById("main-box");
      box.focus();
      const ev = new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true});
      box.dispatchEvent(ev);
      return {cardStillOpen: !!document.querySelector(".ap-where"), defaultPrevented: ev.defaultPrevented};
    });
    check("W6 Finding 6: Esc while focus is in Discord composer leaves card open and does not preventDefault",
      escComposer.cardStillOpen && !escComposer.defaultPrevented, JSON.stringify(escComposer));

    // Finding 2: Load older with eviction -> preserves snapshotted Last I asked / Last answer, keeps links/media in card memory, shows 'not at newest messages' notice!
    await page.locator('[data-wact="load-older"]').click();
    await page.waitForTimeout(160);
    const f2 = await page.evaluate(() => ({
      banner: document.querySelector(".ap-w-older-banner") ? document.querySelector(".ap-w-older-banner").textContent : "",
      goalLbl: document.querySelector(".ap-where .ap-w-sec .ap-w-lbl").textContent,
      goalTxt: document.querySelector(".ap-w-box .ap-w-text").textContent,
      asked: [...document.querySelectorAll(".ap-w-qa-slot .ap-w-sec:nth-child(1) .ap-w-text")].map(n => n.textContent).join(" | "),
      ans: document.querySelector(".ap-w-ans .ap-w-text").textContent,
      linksCount: document.querySelectorAll(".ap-wl-row").length,
      mediaCount: document.querySelectorAll(".ap-wm-tile").length,
      fsWrites: window.__fsWrites.length,
    }));
    check("W6 Finding 2: Load older with store eviction preserves snapshotted Last I asked/Last answer, keeps links & media in memory (0 disk writes), shows plain notice",
      f2.banner.includes("no longer at the newest messages") &&
      f2.goalLbl === "Goal" && f2.goalTxt.includes("True kickoff goal") &&
      f2.asked.includes("Present ask before loading older") &&
      f2.ans.includes("Present answer edited live") &&
      f2.linksCount === 3 && f2.mediaCount === 2 && f2.fsWrites === 0,
      JSON.stringify(f2));

    // Finding 6 (part 2): Esc with focus INSIDE card closes it cleanly
    const escCard = await page.evaluate(() => {
      const card = document.querySelector(".ap-where");
      card.focus();
      const ev = new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true});
      card.dispatchEvent(ev);
      return {cardClosed: !document.querySelector(".ap-where"), defaultPrevented: ev.defaultPrevented};
    });
    check("W6 Finding 6: Esc with focus inside .ap-where closes the card cleanly",
      escCard.cardClosed && escCard.defaultPrevented, JSON.stringify(escCard));

    // Wording: empty thread shows "No agent reply yet. Try Load older."
    await page.evaluate(() => window.__selectChannel("212"));
    await page.locator(".ap-strip .ap-where-btn").click();
    const emptyAns = await page.evaluate(() => document.querySelector(".ap-w-qa-slot .ap-w-sec:nth-child(2) .ap-w-empty").textContent);
    check("W6 wording: empty agent reply says 'No agent reply yet. Try Load older.'",
      emptyAns === "No agent reply yet. Try Load older.", JSON.stringify(emptyAns));

    check("no page errors (W6 Findings 2-6)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // ---- Part 3: Narrow header crowding order with PinnedChannels (c2 icon -> c3 NN%; model/effort/account always visible & wraps to row 2 cleanly) ----
  {
    const pinsState = {
      version: 2,
      pins: [
        {id: "201", guildId: "100", type: 11, name: "stripe-webhook-retry", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "STRP"},
        {id: "204", guildId: "100", type: 11, name: "agents-panel", parentName: "workflow", guildName: "Acme Workspace", recipients: [], short: "AGT"},
        {id: "206", guildId: "100", type: 11, name: "terraform-prod-plan", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "TF"},
      ],
      groups: [],
    };
    const {context, page, errors} = await open(browser, {
      viewport: {width: 1180, height: 760},
      withPins: true,
      bootPinsFirst: true,
      selected: "201",
      store: {PinnedChannels: {state: pinsState}, AgentsPanel: {state: {collapsed: true}}},
      wait: 700,
    });
    const crowd = await page.evaluate(() => {
      const s = document.querySelector(".ap-strip");
      const mod = s.querySelector(".ap-strip-model");
      const logo = mod.querySelector("svg.ap-strip-logo");
      const txt = mod.querySelector(".ap-strip-model-txt");
      const wbTxt = s.querySelector(".ap-wb-txt");
      const wbIco = s.querySelector(".ap-wb-ico");
      const pcRow = document.querySelector(".pc-row.pc-on");
      const hdr = document.querySelector('section[class*="title_"]');
      const ch = document.querySelector('div[class*="children_"]');
      const r = n => { if (!n) return null; const b = n.getBoundingClientRect(); return {x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height), bottom: Math.round(b.bottom)}; };
      const lr = logo ? logo.getBoundingClientRect() : null;
      const tr = txt ? txt.getBoundingClientRect() : null;
      return {
        cls: s.className,
        role: s.getAttribute("role"),
        hasStatusEl: !!s.querySelector(".ap-strip-st, .ap-strip-dot, .ap-strip-word"),
        modDisplay: getComputedStyle(mod).display,
        modWhiteSpace: getComputedStyle(mod).whiteSpace,
        modText: mod.textContent,
        modTitle: mod.title,
        logoProvider: logo ? logo.getAttribute("data-provider") : null,
        logoRect: r(logo),
        logoDeltaY: lr && tr ? Math.abs((lr.top + lr.height / 2) - (tr.top + tr.height / 2)) : null,
        modRect: r(mod),
        wbTxtDisplay: getComputedStyle(wbTxt).display,
        wbIcoRect: r(wbIco),
        stripRect: r(s),
        pinsRect: r(pcRow),
        hdrRect: r(hdr),
        childrenRect: r(ch),
      };
    });
    check("W6 header crowding (1180 px + pins): title stays 1 row, header <= 120px, provider logo & model visible without overlap",
      !crowd.hasStatusEl && crowd.role === "group" && crowd.modDisplay !== "none" && crowd.modWhiteSpace === "normal" &&
      crowd.logoProvider === "claude" && crowd.logoRect && crowd.logoRect.width === 14 && crowd.logoDeltaY <= 2 &&
      crowd.modText === "opus-4-5 · high · work-max" && crowd.modTitle.includes("claude") &&
      crowd.modRect.width >= 80 && crowd.modRect.height > 0 &&
      crowd.wbIcoRect.width > 0 && crowd.childrenRect && crowd.childrenRect.height <= 40 &&
      crowd.hdrRect && crowd.hdrRect.height <= 120 &&
      crowd.pinsRect && crowd.pinsRect.width > 0 && !overlap(crowd.stripRect, crowd.pinsRect),
      JSON.stringify(crowd));

    // Where was I card clears grown header completely (no header overlap)
    await page.locator(".ap-strip .ap-where-btn").click();
    await page.waitForTimeout(120);
    const whereClear = await page.evaluate(() => {
      const hdr = document.querySelector('section[class*="title_"]').getBoundingClientRect();
      const w = document.querySelector(".ap-where").getBoundingClientRect();
      return {hdrBottom: Math.round(hdr.bottom), whereTop: Math.round(w.top)};
    });
    check("W6 grown header: Where was I card sits cleanly below header bottom",
      whereClear.whereTop >= whereClear.hdrBottom, JSON.stringify(whereClear));
    check("no page errors (W6 narrow header crowding)", errors.length === 0, errors.join("; "));
    await context.close();
  }

  // ---- Part 4: Narrow docked mode (1180 px attached) wraps cleanly to row 2 (no 500px blowup) and recovers on detach ----
  {
    const {context, page, errors} = await open(browser, {
      viewport: {width: 1180, height: 760},
      selected: "204",
      store: {AgentsPanel: {state: {collapsed: false, mode: "attached"}}},
      wait: 300,
    });
    const docked = await page.evaluate(() => {
      const s = document.querySelector(".ap-strip");
      const mod = s.querySelector(".ap-strip-model");
      const logo = mod.querySelector("svg.ap-strip-logo");
      const txt = mod.querySelector(".ap-strip-model-txt");
      const hdr = document.querySelector('section[class*="title_"]');
      const tb = document.querySelector('[class*="toolbar_"]');
      const r = n => { const b = n.getBoundingClientRect(); return {x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height)}; };
      const lr = logo.getBoundingClientRect(), tr = txt.getBoundingClientRect();
      return {
        cls: s.className,
        maxW: parseInt(s.style.maxWidth, 10) || 0,
        logoProvider: logo.getAttribute("data-provider"),
        logoDeltaY: Math.abs((lr.top + lr.height / 2) - (tr.top + tr.height / 2)),
        hdrRect: r(hdr),
        stripRect: r(s),
        modRect: r(mod),
        tbRect: r(tb),
      };
    });
    check("W6 narrow docked (1180 px): wraps to row 2 cleanly with aligned provider logo (header <= 120px, readable model width, zero toolbar overlap)",
      docked.cls.includes("ap-strip-wrapped") && docked.hdrRect.height <= 120 &&
      docked.logoProvider === "claude" && docked.logoDeltaY <= 2 &&
      docked.modRect.width >= 100 && !overlap(docked.stripRect, docked.tbRect),
      JSON.stringify(docked));

    // Detach to float -> fitStrip() runs immediately and widens maxWidth (no stale narrow cap)
    await page.locator('[data-act="mode"]').click();
    await page.waitForTimeout(200);
    const detached = await page.evaluate(() => {
      const s = document.querySelector(".ap-strip");
      const hdr = document.querySelector('section[class*="title_"]');
      return {cls: s.className, maxW: parseInt(s.style.maxWidth, 10) || 0, hdrH: Math.round(hdr.getBoundingClientRect().height)};
    });
    await page.setViewportSize({width: 1320, height: 760});
    await page.waitForTimeout(200);
    const wide = await page.evaluate(() => {
      const s = document.querySelector(".ap-strip");
      const hdr = document.querySelector('section[class*="title_"]');
      return {cls: s.className, hdrH: Math.round(hdr.getBoundingClientRect().height)};
    });
    check("W6 dock detach & widen: fitStrip updates immediately on detach and unwraps cleanly at 1320 px",
      detached.maxW > docked.maxW + 200 && !wide.cls.includes("ap-strip-wrapped") && wide.hdrH <= 60, JSON.stringify({dockedMaxW: docked.maxW, detached, wide}));
    check("no page errors (W6 narrow docked & detach)", errors.length === 0, errors.join("; "));
    await context.close();
  }
}

async function captureShots(browser) {
  if (!process.env.SHOT_DIR) return;
  fs.mkdirSync(SHOTS, {recursive: true});
  const pinsState = {
    version: 2,
    pins: [
      {id: "201", guildId: "100", type: 11, name: "stripe-webhook-retry", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "STRP"},
      {id: "204", guildId: "100", type: 11, name: "agents-panel", parentName: "workflow", guildName: "Acme Workspace", recipients: [], short: "AGT", group: "g1"},
      {id: "206", guildId: "100", type: 11, name: "terraform-prod-plan", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "TF", group: "g1"},
    ],
    groups: [{id: "g1", name: "Work", color: "#3fcf8e", collapsed: false}],
  };

  // Shot 1 (W6): Narrow header (1260 px) with pinned chips showing progressive crowding order (status dot kept, model in tooltip, compact Where was I icon, pinned chips still fit)
  const s1 = await open(browser, {
    viewport: {width: 1260, height: 740},
    withPins: true,
    bootPinsFirst: true,
    otherOrbs: true,
    selected: "201",
    store: {PinnedChannels: {state: pinsState}, AgentsPanel: {state: {collapsed: true}}},
    wait: 350,
  });
  await s1.page.screenshot({path: path.join(SHOTS, PREFIX + "01-narrow-header-with-pinned-chips.png")});
  await s1.context.close();

  // Shot 2 (W6): "Where was I" card with video tiles (proxy still-frame + plain play tile), "Earliest loaded message" + hint, and "not at newest messages" notice
  const owner = {id: "u_owner", username: "owner", globalName: "Owner"};
  const agent = {id: "wh_1", username: "claude · opus-4-5", bot: true};
  const shot2Msgs = [
    {
      id: "40001", channel_id: "204", author: owner, timestamp: "2026-12-02T09:10:00Z",
      content: "Confirm proxy video still-frame parameters and Load older safety.",
      attachments: [], embeds: [],
    },
    {
      id: "40002", channel_id: "204", author: agent, webhookId: "wh_1", timestamp: "2026-12-02T09:20:00Z",
      content: "Updated PR https://github.com/acme/workflow/pull/412 and linked thread https://discord.com/channels/100/201/88",
      attachments: [
        {id: "sv1", filename: "walkthrough.mp4", content_type: "video/mp4",
          url: "https://cdn.discordapp.com/attachments/204/1/walkthrough.mp4",
          proxy_url: "https://media.discordapp.net/attachments/204/1/walkthrough.mp4"},
        {id: "sv2", filename: "raw-clip.mp4", content_type: "video/mp4",
          url: "https://cdn.discordapp.com/attachments/204/2/raw-clip.mp4"},
        {id: "si1", filename: "perf-chart.png", content_type: "image/png",
          url: "https://cdn.discordapp.com/attachments/204/3/perf-chart.png",
          proxy_url: "https://media.discordapp.net/attachments/204/3/perf-chart.png"},
      ],
      embeds: [],
    },
    {
      id: "40005", channel_id: "204", author: agent, webhookId: "wh_1", timestamp: "2026-12-02T09:42:00Z",
      content: "Done — snapshotted Last I asked and Last answer before fetching older pages; links and media stay in card memory only.",
      attachments: [], embeds: [],
    },
  ];
  const shot2Older = [
    {
      id: "39001", channel_id: "204", author: owner, timestamp: "2026-12-02T08:15:00Z",
      content: "Earlier middle message loaded after pressing Load older.",
      attachments: [], embeds: [],
    },
  ];
  const s2 = await open(browser, {
    viewport: {width: 1380, height: 960},
    withPins: true,
    bootPinsFirst: true,
    otherOrbs: true,
    selected: "204",
    messagesByChannel: {"204": shot2Msgs},
    messagesMeta: {"204": {hasMoreBefore: true, hasMoreAfter: false}},
    olderPool: {"204": shot2Older},
    evictOnFetch: true,
    store: {
      PinnedChannels: {state: pinsState},
      AgentsPanel: {
        state: {collapsed: true, right: 28, y: 90},
        notes: {"204": "Ready for live Discord five-minute check"},
      },
    },
    wait: 300,
  });
  await s2.page.locator(".ap-strip .ap-where-btn").click();
  await s2.page.waitForTimeout(140);
  await s2.page.locator('[data-wact="load-older"]').click();
  await s2.page.waitForTimeout(180);
  await s2.page.evaluate(() => {
    window.__setMessageMeta("204", {hasMoreBefore: true, hasMoreAfter: true});
    window.plugin.whereEnd = false;
    window.plugin.whereKey = null;
    window.plugin.renderWhereCard();
    window.plugin.positionWhereCard();
    const sc = document.querySelector(".ap-w-scroll");
    if (sc) sc.scrollTop = 0;
  });
  await s2.page.waitForTimeout(180);
  await s2.page.screenshot({path: path.join(SHOTS, PREFIX + "02-where-card-video-tile-and-older-notice.png")});
  await s2.context.close();

  // Shot 3 (W6): New first-install defaults for BOTH AgentsPanel (expanded footer + collapsed '...' command bar) AND ReplyReader settings panel
  const s3 = await open(browser, {
    viewport: {width: 1380, height: 820},
    withPins: true,
    bootPinsFirst: true,
    otherOrbs: true,
    selected: "204",
    store: {PinnedChannels: {state: pinsState}},
    wait: 300,
  });
  await s3.page.locator('[data-act="collapse"]').click();
  await s3.page.waitForTimeout(140);
  // Mount ReplyReader's real getSettingsPanel() (fresh defaults) in a styled BetterDiscord settings card on the left of chat!
  await s3.page.evaluate(readerSrc => {
    const mod = {exports: {}};
    new Function("module", "exports", readerSrc)(mod, mod.exports);
    const rr = new mod.exports();
    rr.start();
    const wrap = document.createElement("div");
    wrap.style.cssText = "position:fixed;left:280px;top:110px;width:540px;padding:16px 18px;border-radius:12px;background:rgba(16,21,27,0.97);border:1px solid rgba(255,255,255,0.12);box-shadow:0 18px 46px -10px rgba(0,0,0,0.82);z-index:200;color:#ecf0f3;font-family:-apple-system,system-ui,sans-serif;";
    const h = document.createElement("div");
    h.textContent = "ReplyReader v1.1.1 — Default settings (first install)";
    h.style.cssText = "font-size:14px;font-weight:700;margin-bottom:10px;color:#fff;";
    wrap.append(h, rr.getSettingsPanel());
    document.body.appendChild(wrap);
  }, READER_SRC);
  await s3.page.waitForTimeout(160);
  await s3.page.screenshot({path: path.join(SHOTS, PREFIX + "03-settings-new-defaults.png")});
  await s3.context.close();
}

async function recordDemoVideo(browser) {
  fs.mkdirSync(SHOTS, {recursive: true});
  const dir = path.join(SHOTS, "video-tmp");
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const viewport = {width: 1360, height: 780};
  const fx = buildWhereFixture();
  const pinsState = {
    version: 2,
    pins: [
      {id: "201", guildId: "100", type: 11, name: "stripe-webhook-retry", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "STRP"},
      {id: "204", guildId: "100", type: 11, name: "agents-panel", parentName: "workflow", guildName: "Acme Workspace", recipients: [], short: "AGT", group: "g1"},
      {id: "206", guildId: "100", type: 11, name: "terraform-prod-plan", parentName: "billing-api", guildName: "Acme Workspace", recipients: [], short: "TF", group: "g1"},
    ],
    groups: [{id: "g1", name: "Work", color: "#3fcf8e", collapsed: false}],
  };

  const {context, page} = await open(browser, {
    viewport,
    withPins: true,
    bootPinsFirst: true,
    pane: false,
    otherOrbs: true,
    selected: "204",
    cursor: true,
    messagesByChannel: fx.messagesByChannel,
    olderPool: fx.olderPool,
    store: {
      PinnedChannels: {state: pinsState},
      AgentsPanel: {state: {collapsed: true, right: 416, y: 90}},
    },
    wait: 400,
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

  const cap = s => page.evaluate(t => window.setCaption(t), s);
  const pause = ms => page.waitForTimeout(ms);
  const moveTo = async (sel, steps = 12) => {
    const b = await page.locator(sel).first().boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, {steps});
    return b;
  };
  const click = async sel => {
    await moveTo(sel);
    await pause(140);
    await page.mouse.down();
    await pause(65);
    await page.mouse.up();
  };

  await page.mouse.move(620, 340);
  await cap("Click 'Where was I' in the thread header bar to open per-thread memory");
  await pause(1200);
  await click(".ap-strip .ap-where-btn");
  await pause(1500);

  await cap("Add a one-line note — it saves per thread and shows under the thread name");
  await click(".ap-w-note-in");
  await page.locator(".ap-w-note-in").fill("Waiting on CI green before merge");
  await page.locator(".ap-w-note-in").blur();
  await pause(900);
  await click('[data-act="collapse"]');
  await pause(1500);
  await click('[data-act="collapse"]');
  await pause(700);

  await cap("Grouped Links shelf (PRs, Pages, Files, Other) with search, Copy & Jump");
  await page.evaluate(() => { const sc = document.querySelector(".ap-w-scroll"); if (sc) sc.scrollTop = 320; });
  await pause(1200);
  await click(".ap-w-search");
  await page.locator(".ap-w-search").fill("github");
  await pause(1100);
  await click('.ap-wl-row [data-wcopy*="pull/412"]');
  await pause(1000);
  await page.locator(".ap-w-search").fill("");
  await pause(700);

  await cap("Media shelf uses lazy thumbnails — click any tile to jump to the message");
  await page.evaluate(() => { const sc = document.querySelector(".ap-w-scroll"); if (sc) sc.scrollTop = sc.scrollHeight; });
  await pause(1100);
  await click('.ap-wm-tile[data-wm-msg="10003"]');
  await pause(1000);

  await cap("'Load older' fetches earlier messages only when you ask (up to 500)");
  await page.evaluate(() => { const sc = document.querySelector(".ap-w-scroll"); if (sc) sc.scrollTop = 0; });
  await click('[data-wact="load-older"]');
  await pause(1400);

  await cap("Card follows channel switches automatically — press Esc to close");
  await page.evaluate(() => window.__selectChannel("201"));
  await pause(1400);
  await page.keyboard.press("Escape");
  await pause(900);

  await cap("");
  await pause(250);
  await cdp.send("Page.stopScreencast");
  await context.close();

  const lines = [];
  frames.forEach((f, i) => {
    lines.push("file '" + f.file + "'", "duration " + Math.max(0.02, (frames[i + 1] || {ts: f.ts + 0.3}).ts - f.ts).toFixed(3));
  });
  lines.push("file '" + frames[frames.length - 1].file + "'");
  fs.writeFileSync(path.join(dir, "list.txt"), lines.join("\n") + "\n");

  const out = path.join(SHOTS, PREFIX + "agents-v1.4-where-was-i.mp4");
  execFileSync(process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg", [
    "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out,
  ], {cwd: dir, stdio: "inherit"});
  fs.rmSync(dir, {recursive: true, force: true});
  const kb = Math.round(fs.statSync(out).size / 1024);
  check("demo video saved under 3 MB (" + kb + " KB)", kb < 3072 && kb > 20, out);
}

async function dockModeTests(browser) {
  // 1. old state without mode -> floating with unchanged rect
  const oldState = {x: 160, y: 120, right: null, w: 380, h: 420, collapsed: false};
  let {context, page, errors} = await open(browser, {store: {AgentsPanel: {state: oldState}}});
  const rect0 = await rect(page, ".ap-root");
  check("dock: old state -> floating with unchanged rect", rect0 && Math.abs(rect0.x - 160) <= 1 && Math.abs(rect0.y - 120) <= 1 && Math.abs(rect0.width - 380) <= 1 && Math.abs(rect0.height - 420) <= 1 && !(await page.locator("#dk-dock-col").count()), JSON.stringify(rect0));

  // 2. mode button -> root inside column (mounted in baseLayer_), mode saved, #dk-dock-css present, ap-sized on, list fills column
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(100);
  const att = await page.evaluate(() => {
    const col = document.getElementById("dk-dock-col"), root = document.querySelector(".ap-root"), grip = document.querySelector(".ap-grip");
    const btn = document.querySelector('[data-act="mode"]'), base = document.querySelector('[class*="baseLayer_"]');
    const cr = col ? col.getBoundingClientRect() : null, rr = root ? root.getBoundingClientRect() : null;
    return {
      inCol: !!(col && col.contains(root)),
      colInBase: !!(base && col && base.contains(col)),
      css: !!document.getElementById("dk-dock-css"),
      mode: window.__store.AgentsPanel.state.mode,
      cls: root.classList.contains("ap-attached"),
      sized: root.classList.contains("ap-sized"),
      maxH: root.style.maxHeight,
      pressed: btn.getAttribute("aria-pressed"),
      title: btn.title,
      gripHidden: getComputedStyle(grip).display === "none",
      fillsCol: !!(cr && rr && Math.abs(rr.height - cr.height) <= 2),
      colH: cr ? Math.round(cr.height) : 0,
      rootH: rr ? Math.round(rr.height) : 0,
    };
  });
  check("dock: mode button attaches root inside column in baseLayer_, saves mode, adds #dk-dock-css, list fills column",
    att.inCol && att.colInBase && att.css && att.mode === "attached" && att.cls && att.sized && att.maxH === "" && att.pressed === "true" && att.title === "Float" && att.gripHidden && att.fillsCol,
    JSON.stringify(att));

  // 2b. header arrow keys no-op while attached
  const attachedBox = await rect(page, ".ap-root");
  await page.locator(".ap-header").focus();
  await page.keyboard.press("ArrowLeft");
  const afterArrow = await rect(page, ".ap-root");
  check("dock: header arrow keys no-op while attached", attachedBox && afterArrow && attachedBox.x === afterArrow.x && attachedBox.y === afterArrow.y, JSON.stringify({attachedBox, afterArrow}));

  // 2c. Agents extra: modal does NOT hide attached panel (stacking handles modals), while settings layer DOES hide it
  await page.evaluate(() => window.__openImageModal(true));
  await page.waitForTimeout(100);
  const modalState = await page.evaluate(() => ({covered: document.querySelector(".ap-root").classList.contains("ap-covered"), fn: window.plugin.isCoveredByDiscord()}));
  await page.evaluate(() => window.__openImageModal(false));
  await page.evaluate(() => window.__openSettingsLayer(true));
  await page.waitForTimeout(100);
  const settingsState = await page.evaluate(() => ({covered: document.querySelector(".ap-root").classList.contains("ap-covered")}));
  await page.evaluate(() => window.__openSettingsLayer(false));
  await page.waitForTimeout(100);
  check("dock: modal does not hide attached Agents panel; settings layer still hides it", !modalState.covered && !modalState.fn && settingsState.covered, JSON.stringify({modalState, settingsState}));

  // 2d. Agents extra: where-card and toasts sit left of dkDock().rect().left
  await page.locator(".ap-where-btn").click();
  await page.waitForTimeout(120);
  const rightAnchor = await page.evaluate(() => {
    window.plugin.showAlertToast("Build finished", "finished");
    const dkR = window.__dcDock.rect();
    const wR = document.querySelector(".ap-where") ? document.querySelector(".ap-where").getBoundingClientRect() : null;
    const tR = document.querySelector(".ap-toasts") ? document.querySelector(".ap-toasts").getBoundingClientRect() : null;
    return {
      dkLeft: dkR ? Math.round(dkR.left) : null,
      whereRight: wR ? Math.round(wR.right) : null,
      toastRight: tR ? Math.round(tR.right) : null,
    };
  });
  check("dock: where-card and alert toasts sit left of dkDock().rect().left",
    rightAnchor.dkLeft && rightAnchor.whereRight && rightAnchor.toastRight && rightAnchor.whereRight <= rightAnchor.dkLeft && rightAnchor.toastRight <= rightAnchor.dkLeft,
    JSON.stringify(rightAnchor));
  await page.evaluate(() => window.plugin.closeWhereCard());

  // 3. collapse -> circle, column and style gone; expand -> back in column
  await page.locator(".ap-toggle").click();
  await page.waitForTimeout(220);
  const colGone = await page.evaluate(() => ({col: !!document.getElementById("dk-dock-col"), css: !!document.getElementById("dk-dock-css"), collapsed: document.querySelector(".ap-root").classList.contains("ap-collapsed")}));
  const orbBox = await rect(page, ".ap-orb");
  check("dock: collapse -> circle, column and style gone", !colGone.col && !colGone.css && colGone.collapsed && orbBox && orbBox.width === 32 && orbBox.height === 32, JSON.stringify({colGone, orbBox}));
  await page.locator(".ap-orb").click();
  await page.waitForTimeout(220);
  const backIn = await page.evaluate(() => ({inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".ap-root"))), css: !!document.getElementById("dk-dock-css")}));
  check("dock: expand returns panel to column", backIn.inCol && backIn.css, JSON.stringify(backIn));

  // 4. float again -> previous x/y/w/h
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(100);
  const floatBack = await rect(page, ".ap-root");
  const floatInfo = await page.evaluate(() => ({col: !!document.getElementById("dk-dock-col"), css: !!document.getElementById("dk-dock-css"), mode: window.__store.AgentsPanel.state.mode}));
  check("dock: float again restores previous x/y/w/h and removes column", !floatInfo.col && !floatInfo.css && floatInfo.mode === "float" && floatBack && Math.abs(floatBack.x - 160) <= 1 && Math.abs(floatBack.y - 120) <= 1 && Math.abs(floatBack.width - 380) <= 1 && Math.abs(floatBack.height - 420) <= 1, JSON.stringify({floatBack, floatInfo}));

  // 5. quick drop at right edge (< 300 ms) stays floating; hold >= 300 ms shows hint and attaches on drop
  const hbQ = await page.locator(".ap-header").boundingBox();
  await page.mouse.move(hbQ.x + 40, hbQ.y + 10); await page.mouse.down();
  await page.mouse.move(1470, 200, {steps: 4});
  const quickHint = await page.evaluate(() => { const h = document.querySelector(".dk-hint"); return !!(h && getComputedStyle(h).display !== "none"); });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const quickRes = await page.evaluate(() => ({mode: window.__store.AgentsPanel.state.mode, inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".ap-root")))}));
  check("dock: quick drop at right edge (< 300 ms) shows no hint and stays floating", !quickHint && quickRes.mode === "float" && !quickRes.inCol, JSON.stringify({quickHint, quickRes}));

  const hb0 = await page.locator(".ap-header").boundingBox();
  await page.mouse.move(hb0.x + 40, hb0.y + 10); await page.mouse.down();
  await page.mouse.move(1470, 200, {steps: 4});
  await page.waitForTimeout(600);
  const hintOn = await page.evaluate(() => { const h = document.querySelector(".dk-hint"); return !!(h && getComputedStyle(h).display !== "none"); });
  await page.mouse.up();
  await page.waitForTimeout(100);
  const dropAtt = await page.evaluate(() => {
    const h = document.querySelector(".dk-hint");
    return {inCol: !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(document.querySelector(".ap-root"))),
      hintVisible: !!(h && getComputedStyle(h).display !== "none"), mode: window.__store.AgentsPanel.state.mode};
  });
  check("dock: holding floating panel at right edge >= 300 ms shows hint and attaches on drop", hintOn && dropAtt.inCol && !dropAtt.hintVisible && dropAtt.mode === "attached", JSON.stringify({hintOn, dropAtt}));

  // 6. handle drag -> width clamped and saved (viewport 1480 -> 45% = 666 -> max 640)
  const hBox = await page.locator(".dk-handle").boundingBox();
  await page.mouse.move(hBox.x + 2, hBox.y + 60); await page.mouse.down();
  await page.mouse.move(100, hBox.y + 60, {steps: 8}); await page.mouse.up();
  await page.waitForTimeout(60);
  const maxDrag = await page.evaluate(() => ({w: window.__dcDock.width(), saved: window.__store.DcDock && window.__store.DcDock.state && window.__store.DcDock.state.width}));
  const hBox2 = await page.locator(".dk-handle").boundingBox();
  await page.mouse.move(hBox2.x + 2, hBox2.y + 60); await page.mouse.down();
  await page.mouse.move(1470, hBox2.y + 60, {steps: 8}); await page.mouse.up();
  await page.waitForTimeout(60);
  const minDrag = await page.evaluate(() => ({w: window.__dcDock.width(), saved: window.__store.DcDock && window.__store.DcDock.state && window.__store.DcDock.state.width}));
  check("dock: handle drag clamps to [280, 640] and saves width", maxDrag.w === 640 && maxDrag.saved === 640 && minDrag.w === 280 && minDrag.saved === 280, JSON.stringify({maxDrag, minDrag}));

  // 7. header drag out -> floating past 24 px threshold
  const colRect = await page.locator("#dk-dock-col").boundingBox();
  const ahb = await page.locator(".ap-header").boundingBox();
  await page.mouse.move(ahb.x + 40, ahb.y + 10); await page.mouse.down();
  await page.mouse.move(colRect.x - 10, ahb.y + 10, {steps: 4});
  const stillAttached = await page.evaluate(() => window.plugin.state.mode === "attached");
  await page.mouse.move(colRect.x - 120, ahb.y + 80, {steps: 6});
  await page.mouse.up();
  await page.waitForTimeout(100);
  const draggedOut = await page.evaluate(() => ({mode: window.__store.AgentsPanel.state.mode, col: !!document.getElementById("dk-dock-col"), inBody: document.querySelector(".ap-root").parentNode === document.body}));
  check("dock: header drag out -> floating past 24 px threshold", stillAttached && draggedOut.mode === "float" && !draggedOut.col && draggedOut.inBody, JSON.stringify({stillAttached, draggedOut}));

  // 8. stop()+start() within 1.5 s -> column never removed; stop() alone -> gone after grace
  await page.locator('[data-act="mode"]').click();
  await page.waitForTimeout(100);
  const reload = await page.evaluate(async () => {
    const colBefore = document.getElementById("dk-dock-col");
    let removed = false;
    const obs = new MutationObserver(() => { if (!colBefore.isConnected) removed = true; });
    obs.observe(colBefore.parentNode, {childList: true});
    window.plugin.stop();
    const hasPh = !!document.querySelector(".dk-ph");
    await new Promise(r => setTimeout(r, 120));
    window.plugin.start();
    await new Promise(r => setTimeout(r, 80));
    obs.disconnect();
    const colAfter = document.getElementById("dk-dock-col");
    return {same: colBefore === colAfter, removed, hasPh, inCol: !!(colAfter && colAfter.contains(document.querySelector(".ap-root")))};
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
    const ok = reg.v === 5 && destroyed && reg.has("dummy") && reg.has("agents") &&
      !!(document.getElementById("dk-dock-col") && document.getElementById("dk-dock-col").contains(dummy));
    reg.detach("dummy"); dummy.remove();
    return {ok, v: reg.v, destroyed};
  });
  check("dock: fake v0 window.__dcDock upgraded with entries kept", upgraded.ok, JSON.stringify(upgraded));
  check("dock: no page errors", errors.length === 0, errors.join("; "));
  await context.close();
}

async function main() {
  const video = process.argv.includes("--video");
  staticChecks();
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  try {
    if (video) {
      await recordDemoVideo(browser);
    } else {
      await dockBadgeAndReadSplit(browser);
      await fiveGroupsSortingAndJump(browser);
      await filterSnoozeAndSettings(browser);
      await stripAndCompactRules(browser);
      await stalePublicApiHiddenAndStop(browser);
      await coexistenceWithPinnedChannels(browser);
      await statusDotsAndPinsPanes(browser);
      await sidebarHoverCard(browser);
      await finishedAlertsAndSelfCheck(browser);
      await reviewFindingsW2b(browser);
      await navigationFallbackW3(browser);
      await commandBarAndBuilderW3(browser);
      await reviewFindingsW3b(browser);
      await whereWasICardW5(browser);
      await finalFixesW6(browser);
      await dockModeTests(browser);
      await captureShots(browser);
    }
  } finally {
    await browser.close();
  }
  for (const r of results) console.log(r.filter(Boolean).join("  "));
  const fails = results.filter(r => r[0] === "FAIL").length;
  console.log(results.length + " checks, " + (fails ? fails + " FAILED" : "all passed"));
  process.exitCode = fails ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
