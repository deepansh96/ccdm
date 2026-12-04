// Headless checks, detector fixture suite, style-recalc performance check, and screenshots for ReplyReader v1.1.0.
// Usage: PW=<playwright-core> CHROME=<headless shell> SHOT_DIR=<dir> SHOT_PREFIX=<p> node reader/harness/run.js
const path = require("path"), fs = require("fs");
const {chromium} = require(process.env.PW || "playwright-core");

const READER = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOT_DIR || path.join(READER, "shots");
const PREFIX = process.env.SHOT_PREFIX || "";
const PAGE = "file://" + path.join(__dirname, "harness.html");
const SRC = fs.readFileSync(path.join(READER, "ReplyReader.plugin.js"), "utf8");
const SHAPES = JSON.parse(fs.readFileSync(path.join(__dirname, "shapes.json"), "utf8"));

const results = [];
const check = (name, ok, extra) => {
  results.push([ok ? "PASS" : "FAIL", name, ok ? "" : String(extra === undefined ? "" : extra).slice(0, 600)]);
};
const overlap = (a, b) => !!(a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height);

const T0 = Date.parse("2026-12-02T10:00:00Z");
const iso = sec => new Date(T0 + sec * 1000).toISOString();

function mkOwner(id, content, sec) {
  return {
    id: String(id), channel_id: "204", content,
    author: {id: "owner-1", username: "owner"},
    webhookId: null, attachments: [], embeds: [], reactions: [],
    timestamp: iso(sec), editedTimestamp: null, type: 0, mentions: [],
  };
}
function mkGuest(id, content, sec) {
  return {
    id: String(id), channel_id: "204", content,
    author: {id: "guest-9", username: "guest"},
    webhookId: null, attachments: [], embeds: [], reactions: [],
    timestamp: iso(sec), editedTimestamp: null, type: 0, mentions: [],
  };
}
function mkAgent(id, content, sec, opts = {}) {
  return {
    id: String(id), channel_id: opts.cid || "204", content,
    author: {id: opts.authorId || "wh-1", username: opts.username || "billing-api-claude · 42%"},
    webhookId: opts.webhookId !== undefined ? opts.webhookId : "wh-1",
    attachments: [], embeds: [], reactions: opts.reactions || [],
    timestamp: iso(sec), editedTimestamp: opts.editedTimestamp || null, type: 0, mentions: [],
    _subheader: opts.subheader || null,
  };
}
function longLines(n, prefix = "Detailed trace line") {
  const arr = [];
  for (let i = 1; i <= n; i++) arr.push(prefix + " " + i + ": checked handler state and verified output.");
  return arr.join("\n");
}

async function open(browser, opts = {}) {
  const viewport = opts.viewport || {width: 1400, height: 860};
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: opts.scale || 1,
    timezoneId: "UTC",
    reducedMotion: opts.reduced ? "reduce" : "no-preference",
  });
  await context.addInitScript(rr => { window.__RR = rr; }, {
    src: SRC,
    selected: opts.selected || "204",
    messagesByChannel: opts.messagesByChannel || {},
    metaByChannel: opts.metaByChannel || {},
    unmountedIds: opts.unmountedIds || [],
    agentState: opts.agentState || null,
    fakeCmdBarBefore: !!opts.fakeCmdBarBefore,
    fakeCmdBarAfter: !!opts.fakeCmdBarAfter,
    pane: !!opts.pane,
    paneChannel: opts.paneChannel || null,
    sidebarHidden: !!opts.sidebarHidden,
    startAtBottom: !!opts.startAtBottom,
    store: opts.store || {},
    hidden: !!opts.hidden,
    cursor: !!opts.cursor,
    boot: opts.boot !== false,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(PAGE);
  await page.waitForTimeout(opts.wait === undefined ? 120 : opts.wait);
  return {context, page, errors};
}

function staticChecks() {
  const code = SRC.replace(/const CSS = `[\s\S]*?`;/, "");
  const css = (SRC.match(/const CSS = `([\s\S]*?)`;/) || [])[1] || "";
  check("metadata: @name ReplyReader @version 1.1.1", /@name ReplyReader\b/.test(SRC) && /@version 1\.1\.1\b/.test(SRC));
  check("source: no innerHTML / outerHTML / insertAdjacentHTML / document.write", !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
  check("source: no network APIs", !/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|BdApi\.Net|https?:\/\/(?!example)/.test(code));
  check("source: zero require() calls (no local file reads)", (code.match(/\brequire\s*\(/g) || []).length === 0);
  check("source: single setInterval and POLL_MS >= 5000", (code.match(/\bsetInterval\s*\(/g) || []).length === 1 && Number((code.match(/const POLL_MS = (\d+)/) || [])[1]) >= 5000);
  check("source: no MutationObserver anywhere", !/\bMutationObserver\b/.test(code));
  check("source: no height measuring (no measureMessage) and no scroll listener", !/measureMessage|addEventListener\("scroll"/.test(code));
  check("css: no z-index on .rr-qbar-slot, no backdrop-filter, no infinite animation",
    !/\.rr-qbar-slot\s*\{[^}]*z-index/.test(css) && !/backdrop-filter/.test(css) && !/infinite/.test(css));

  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const bad = [];
  let i = 0, buf = "";
  while (i < clean.length) {
    const ch = clean[i++];
    if (ch === "{") {
      const sel = buf.trim(); buf = "";
      if (sel.startsWith("@media") || sel.startsWith("@keyframes")) continue;
      for (const s of sel.split(",")) {
        if (!/^\.rr-(qbar-slot|settings|jump-flash)\b/.test(s.trim())) bad.push(s.trim());
      }
      let d = 1;
      while (d && i < clean.length) { const c = clean[i++]; if (c === "{") d++; else if (c === "}") d--; }
    } else if (ch === "}") { buf = ""; }
    else buf += ch;
  }
  check("css: every static selector scoped under .rr-qbar-slot, .rr-settings, or .rr-jump-flash", bad.length === 0, bad.join(" | "));
}

function shapesFixtureChecks() {
  // Run detector directly over all 25 synthetic shapes in shapes.json
  const mod = {exports: {}};
  const stubBdApi = {Data: {load: () => null, save: () => {}}, DOM: {addStyle: () => {}, removeStyle: () => {}}};
  new Function("module", "exports", "BdApi", SRC)(mod, mod.exports, stubBdApi);
  const detect = mod.exports.detectQuestionAndOptions;

  let passed = 0;
  const failures = [];
  for (const s of SHAPES) {
    const res = detect(s.messages);
    const gotShown = Boolean(res);
    const gotOpts = res ? res.options.map(o => o.key) : [];
    const gotQ = res ? res.question : "";
    const ok = gotShown === s.expect.shown &&
      JSON.stringify(gotOpts) === JSON.stringify(s.expect.options) &&
      gotQ === s.expect.question;
    if (ok) passed++;
    else failures.push(s.name + ": expected " + JSON.stringify(s.expect) + " got " + JSON.stringify({shown: gotShown, options: gotOpts, question: gotQ}));
  }
  check("shapes.json detector suite: all " + SHAPES.length + " synthetic shapes match expected output (" + passed + "/" + SHAPES.length + ")",
    failures.length === 0, failures.join(" ; "));
}

async function reactionFlowAndDetection(browser) {
  // Finding 1 (MUST-FIX): answer by reaction (🇦, then ✅/👍), followed by new agent question -> bar MUST appear!
  const {context, page, errors} = await open(browser, {
    selected: "204",
    fakeCmdBarBefore: true,
    pane: true,
    messagesByChannel: {
      "204": [
        mkOwner("r0", "Check deployment options", 0),
        mkAgent("r1", "Which region?\n🇦 us-east\n🇧 eu-west\n🇨 ap-south\n🇩 us-west\n🇪 eu-central\n🇫 ap-northeast", 10),
      ],
    },
  });

  // 1. A-F options (Finding 6)
  const keysAF = await page.evaluate(() => [...document.querySelectorAll(".rr-opt")].map(b => b.getAttribute("data-rr-key")).join(","));
  check("Finding 6: emoji options 🇦-🇫 detected as A,B,C,D,E,F", keysAF === "A,B,C,D,E,F", keysAF);

  // 2. Owner reacts 🇦 on r1 -> bar hides (0 px idle!)
  await page.evaluate(() => window.__editMessage("204", "r1", {reactions: [{emoji: {name: "🇦"}, count: 1, me: true}]}));
  await page.waitForTimeout(300);
  check("Finding 1 & 3: owner 🇦 reaction hides bar and removes slot (0 px when idle)",
    await page.evaluate(() => !document.querySelector(".rr-qbar-slot") && !document.querySelector(".rr-qbar")));

  // 3. Agent posts NEW question r2 WITHOUT owner typing a message -> bar MUST reappear for r2!
  await page.evaluate(m => window.__pushMessage("204", m),
    mkAgent("r2", "Got it (us-east). Next choice:\n**A) Run smoke tests**\n- Checks auth and billing\n- Takes ~2 min\n**B) Skip smoke tests**\n- Faster deploy\n\nSteps after:\n1. Tag release\n2. Push image", 25));
  await page.waitForTimeout(300);
  const afterReactNewQ = await page.evaluate(() => ({
    shown: !!document.querySelector(".rr-qbar"),
    keys: [...document.querySelectorAll(".rr-opt")].map(b => b.getAttribute("data-rr-key")).join(","),
    showBtn: document.querySelector(".rr-jump") ? document.querySelector(".rr-jump").textContent : "",
  }));
  check("Finding 1, 4 & 5: after reaction answer, new question appears with A,B (not 1,2) across description lines, and 'Show message' label",
    afterReactNewQ.shown && afterReactNewQ.keys === "A,B" && afterReactNewQ.showBtn === "Show message",
    JSON.stringify(afterReactNewQ));

  // 4. Owner reacts 👍 (non-letter reaction!) -> counts as an answer and hides bar; next agent question still shows!
  await page.evaluate(() => window.__editMessage("204", "r2", {reactions: [{emoji: {name: "👍"}, count: 1, me: true}]}));
  await page.waitForTimeout(300);
  const hidOnThumbsUp = await page.evaluate(() => !document.querySelector(".rr-qbar"));
  await page.evaluate(m => window.__pushMessage("204", m),
    mkAgent("r3", "Smoke tests passed. Ready to promote to prod? I can also hold until morning.", 40));
  await page.waitForTimeout(300);
  const afterThumbsQ = await page.evaluate(() => document.querySelector(".rr-q-text") ? document.querySelector(".rr-q-text").textContent : "");
  check("Finding 1 & '?' rule: 👍 reaction answers previous turn; next reply's mid-line '?' sentence shows",
    hidOnThumbsUp && afterThumbsQ === "Ready to promote to prod?", JSON.stringify({hidOnThumbsUp, afterThumbsQ}));

  // 5. Finding 11: non-agent webhook inside a CCDM channel is ignored!
  await page.evaluate(m => window.__pushMessage("204", m),
    mkAgent("r4", "Alert: should we restart?\nA) Yes\nB) No", 45, {username: "Sentry", webhookId: "wh-sentry"}));
  await page.waitForTimeout(300);
  const stillR3 = await page.evaluate(() => ({
    q: document.querySelector(".rr-q-text") ? document.querySelector(".rr-q-text").textContent : "",
    opts: document.querySelectorAll(".rr-opt").length,
  }));
  check("Finding 11: non-agent webhook ('Sentry') inside CCDM channel ignored (keeps previous agent question, no options)",
    stillR3.q === "Ready to promote to prod?" && stillR3.opts === 0, JSON.stringify(stillR3));

  // 6. Finding 10: inline empty message-edit textbox inside #main does NOT fool mainChatBox() when main composer has text!
  await page.evaluate(m => window.__pushMessage("204", m),
    mkAgent("r5", "Pick one:\nA) Fast\nB) Safe", 55));
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    window.__openInlineEditBox("r0", ""); // empty edit textbox earlier in #main!
    document.getElementById("main-box").textContent = "my unsent draft";
  });
  await page.locator('.rr-opt[data-rr-key="A"]').click();
  await page.waitForTimeout(60);
  const editBoxRes = await page.evaluate(() => ({
    mainText: document.getElementById("main-box").textContent,
    note: document.querySelector(".rr-note.rr-note-on") ? document.querySelector(".rr-note.rr-note-on").textContent : "",
    sends: window.__sends,
    sendCalls: window.__sendMessageCalls.length,
    reactCalls: window.__reactionCalls.length,
  }));
  check("Finding 10 & wording: empty inline edit box ignored; main draft preserved, note reads 'Box has text: clear it to insert A'",
    editBoxRes.mainText === "my unsent draft" &&
    editBoxRes.note === "Box has text: clear it to insert A" &&
    editBoxRes.sends === 0 && editBoxRes.sendCalls === 0 && editBoxRes.reactCalls === 0,
    JSON.stringify(editBoxRes));

  // Clear box -> click B inserts "B" without sending
  await page.evaluate(() => { document.getElementById("main-box").textContent = ""; });
  await page.locator('.rr-opt[data-rr-key="B"]').click();
  await page.waitForTimeout(60);
  const insB = await page.evaluate(() => ({
    box: document.getElementById("main-box").textContent,
    pane: document.getElementById("pane-box").textContent,
    sends: window.__sends,
    sendCalls: window.__sendMessageCalls.length,
  }));
  check("clicking B inserts 'B' into empty main composer without sending or touching side pane",
    insB.box === "B" && insB.pane === "" && insB.sends === 0 && insB.sendCalls === 0, JSON.stringify(insB));

  // 7. Finding 9: autocomplete suggestion popup sits ON TOP of .rr-qbar-slot (not covered!)
  await page.evaluate(() => window.__showAutocomplete(true));
  await page.waitForTimeout(60);
  const popupOnTop = await page.evaluate(() => {
    const pop = document.getElementById("autocomplete-popup");
    const qbar = document.querySelector(".rr-qbar");
    const pr = pop.getBoundingClientRect();
    const qr = qbar.getBoundingClientRect();
    const hitX = Math.round(qr.left + qr.width / 2);
    const hitY = Math.round(Math.max(pr.top + 8, Math.min(pr.bottom - 8, qr.top + qr.height / 2)));
    const hit = document.elementFromPoint(hitX, hitY);
    return {overlaps: pr.bottom > qr.top && pr.top < qr.bottom, hitInPopup: !!(hit && pop.contains(hit))};
  });
  check("Finding 9: Discord suggestion popup renders on top of question bar (not covered)",
    popupOnTop.overlaps && popupOnTop.hitInPopup, JSON.stringify(popupOnTop));
  await page.evaluate(() => window.__showAutocomplete(false));

  // 8. Finding 12: "Show message" for off-screen/unmounted message falls back to Discord's jumpToMessage
  await page.evaluate(() => {
    const li = document.querySelector("#main #chat-messages-204-r5");
    if (li) li.remove();
    window.__jumpCalls.length = 0;
  });
  await page.locator(".rr-jump").click();
  await page.waitForTimeout(60);
  const jumpFallback = await page.evaluate(() => window.__jumpCalls.slice());
  check("Finding 12: 'Show message' on off-screen message falls back to jumpToMessage({channelId, messageId, flash: true})",
    jumpFallback.length === 1 && jumpFallback[0][0].channelId === "204" && jumpFallback[0][0].messageId === "r5" && jumpFallback[0][0].flash === true,
    JSON.stringify(jumpFallback));

  // 9. Finding 2d: hasMoreAfter = true (older history window after jump) hides the bar
  await page.evaluate(() => window.__setCollectionMeta("204", {hasMoreAfter: true}));
  await page.waitForTimeout(300);
  check("Finding 2d: hasMoreAfter=true (older history window) hides the question bar",
    await page.evaluate(() => !document.querySelector(".rr-qbar")));
  await page.evaluate(() => window.__setCollectionMeta("204", {hasMoreAfter: false}));
  await page.waitForTimeout(300);
  check("returning to live window (hasMoreAfter=false) restores the question bar",
    await page.evaluate(() => !!document.querySelector(".rr-qbar")));

  check("no page errors (reactionFlowAndDetection)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function layoutWrappingPinAndBootOrder(browser) {
  // Finding 3: 700 px chat width with long question and 4 options + 0 px idle + keep pinned to bottom!
  const filler = [];
  for (let i = 1; i <= 10; i++) {
    filler.push(mkOwner("fl-o-" + i, "Check step " + i, i * 20));
    filler.push(mkAgent("fl-a-" + i, "Completed step " + i + " and verified all assertions.", i * 20 + 5));
  }
  const {context, page, errors} = await open(browser, {
    viewport: {width: 980, height: 800}, // sidebar 250px -> chat width ~730px (close to 700px)
    selected: "204",
    fakeCmdBarBefore: true,
    startAtBottom: true,
    messagesByChannel: {"204": filler},
  });

  // Idle: 0 px (no slot mounted at all!)
  const idle = await page.evaluate(() => {
    const sc = document.getElementById("main-scroller");
    return {
      slot: !!document.querySelector(".rr-qbar-slot"),
      chatW: Math.round(sc.clientWidth),
      atBottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight <= 6,
    };
  });
  check("Finding 3: question bar takes 0 px when idle (slot absent)", !idle.slot && idle.atBottom, JSON.stringify(idle));

  // Push long question + 4 long options -> wraps onto 2+ rows, <= 112 px, all 4 visible, list stays pinned to bottom!
  await page.evaluate(m => window.__pushMessage("204", m), mkAgent("w-q1", [
    "Before I open the migration PR for the multi-tenant billing pipeline, which rollout strategy should we use for the webhook worker backfill?",
    "🇦 Dual-write into both tables for 24 hours with shadow read verification",
    "🇧 Pause incoming webhook workers for 45 seconds and migrate cleanly",
    "🇨 Backfill tenants one shard at a time using a background cursor job",
    "🇩 Keep legacy table as primary and mirror only new events for now",
  ].join("\n"), 400));
  await page.waitForTimeout(300);

  const narrow = await page.evaluate(() => {
    const sc = document.getElementById("main-scroller");
    const slot = document.querySelector(".rr-qbar-slot").getBoundingClientRect();
    const bar = document.querySelector(".rr-qbar").getBoundingClientRect();
    const cmd = document.querySelector(".ap-cmdbar").getBoundingClientRect();
    const opts = [...document.querySelectorAll(".rr-opt")].map(b => {
      const r = b.getBoundingClientRect();
      return {key: b.getAttribute("data-rr-key"), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), right: Math.round(r.right)};
    });
    const rows = new Set(opts.map(o => o.y)).size;
    return {
      slotBottom: Math.round(slot.bottom), cmdTop: Math.round(cmd.top),
      barH: Math.round(bar.height), barRight: Math.round(bar.right),
      opts, rows,
      allInside: opts.every(o => o.right <= bar.right + 1),
      atBottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight <= 12,
    };
  });
  check("Finding 3: at ~700 px chat width, 4 options wrap onto 2 rows, all visible inside bar, max-height <= 112 px, above .ap-cmdbar",
    narrow.opts.length === 4 && narrow.rows >= 2 && narrow.allInside && narrow.barH <= 112 && narrow.slotBottom < narrow.cmdTop,
    JSON.stringify(narrow));
  check("Finding 3: message list stays pinned to bottom when question bar appears",
    narrow.atBottom === true, JSON.stringify({atBottom: narrow.atBottom}));

  check("no page errors (layoutWrappingPinAndBootOrder A)", errors.length === 0, errors.join("; "));
  await context.close();

  // Reverse boot order: .ap-cmdbar mounts AFTER ReplyReader -> slot stays directly above .ap-cmdbar
  const b = await open(browser, {
    selected: "204",
    fakeCmdBarAfter: true,
    messagesByChannel: {"204": [mkOwner("b0", "Hi", 0), mkAgent("b1", "Proceed?\nA) Yes\nB) No", 10)]},
  });
  await b.page.evaluate(() => window.plugin.tick());
  const bPos = await b.page.evaluate(() => {
    const slot = document.querySelector(".rr-qbar-slot").getBoundingClientRect();
    const cmd = document.querySelector(".ap-cmdbar").getBoundingClientRect();
    return {slotBottom: Math.round(slot.bottom), cmdTop: Math.round(cmd.top)};
  });
  check("reverse boot (.ap-cmdbar after ReplyReader): question bar stays directly above .ap-cmdbar",
    bPos.slotBottom < bPos.cmdTop, JSON.stringify(bPos));
  check("no page errors (layoutWrappingPinAndBootOrder B)", b.errors.length === 0, b.errors.join("; "));
  await b.context.close();
}

async function textFoldingViewportGapJumpTargetAndSplitFold(browser) {
  // Build a channel scrolled to bottom where older messages sit ABOVE the viewport (never in viewport on first decision):
  // - split-p1 (18 lines) + split-p2 (22 lines, 6 s later) -> joined split group = 40 lines, posted 5 min before owner -> FOLDS AS ONE UNIT!
  // - jump-long (42 lines) -> marked as col.jumpTargetId -> NEVER folded!
  // - rapid-unread (42 lines) -> posted only 30 s before owner's next message (< 2 min!) -> NEVER folded!
  // - visible-long (42 lines) -> in the viewport right now when owner replies 5 min later -> NEVER folded!
  // - filler messages at bottom so older ones are off-screen above viewport initially
  const msgs = [
    mkAgent("split-p1", longLines(18, "Split part one line"), 0, {username: "billing-api-claude · 40%"}),
    mkAgent("split-p2", longLines(22, "Split part two line"), 6, {username: "billing-api-claude · 40%", subheader: "Subheader stays visible"}),
    mkAgent("jump-long", longLines(42, "Jump target line"), 60, {username: "billing-api-claude · 42%"}),
    mkOwner("own-1", "Looks good, keep going.", 360), // 5 min after jump-long & split-p2 (>= 2 min!)
    mkAgent("rapid-unread", longLines(42, "Rapid unread update"), 400, {username: "billing-api-claude · 45%"}),
    mkOwner("own-2", "Wait I was typing while you posted!", 430), // only 30 s after rapid-unread (< 2 min!)
    ...Array.from({length: 8}, (_, i) => mkAgent("pad-" + i, "Short status update " + i + " after previous work.", 500 + i * 30)),
    mkOwner("own-3", "Final ack.", 900),
    mkAgent("newest-long", longLines(46, "Newest agent reply"), 960, {username: "billing-api-claude · 52%"}),
  ];

  const {context, page, errors} = await open(browser, {
    viewport: {width: 1360, height: 760},
    selected: "204",
    pane: true,
    paneChannel: "204",
    startAtBottom: true,
    store: {ReplyReader: {settings: {showQuestionBar: true, foldEnabled: true, joinSplitParts: true}}},
    metaByChannel: {"204": {jumpTargetId: "jump-long", hasMoreAfter: false}},
    messagesByChannel: {"204": msgs},
  });

  // Check Finding 8: 0 scroll listeners, 1 click listener on #main-scroller
  const scListeners = await page.evaluate(() => window.__scrollerListeners.map(x => x.type));
  check("Finding 8: zero scroll listeners and exactly 1 click listener on chat scroller",
    scListeners.length === 1 && scListeners[0] === "click", JSON.stringify(scListeners));

  // Check Finding 7 + Finding 13 + Finding 2a/2b/2c:
  const state = await page.evaluate(() => {
    const mc = id => {
      const n = document.querySelector("#main #message-content-" + id);
      return n ? getComputedStyle(n).maxHeight : "missing";
    };
    const disp = id => {
      const n = document.querySelector("#main #chat-messages-204-" + id);
      return n ? getComputedStyle(n).display : "missing";
    };
    const pill = id => {
      const n = document.querySelector("#main #chat-messages-204-" + id);
      return n ? getComputedStyle(n, "::after").content : "missing";
    };
    const cssText = (document.getElementById("rr-dynamic") || {}).textContent || "";
    const paneMc = document.querySelector("#cp-pane #message-content-split-p1");
    return {
      splitP1MaxH: mc("split-p1"),
      splitP1Pill: pill("split-p1"),
      splitP2Disp: disp("split-p2"),
      splitP2Pill: pill("split-p2"),
      jumpLongMaxH: mc("jump-long"),
      rapidUnreadMaxH: mc("rapid-unread"),
      newestLongMaxH: mc("newest-long"),
      paneSplitP1MaxH: paneMc ? getComputedStyle(paneMc).maxHeight : "missing",
      usesIdContentSelector: cssText.includes("#message-content-split-p1:not(.cp-root *)"),
      joinSpacingOnly: !cssText.includes('[class*="messageContent_"]') && !cssText.includes('h3[class*="header_"]') && !cssText.includes('img[class*="avatar_"]') && cssText.includes("#chat-messages-204-split-p2:not(.cp-root *)"),
    };
  });

  check("Finding 13: joined split reply (18+22=40 lines) folds as ONE unit (part 1 folded with 40-line pill, part 2 hidden, no fade in middle)",
    state.splitP1MaxH === "264px" && /^"Show all \(\d+ lines\)"$/.test(state.splitP1Pill) && state.splitP2Disp === "none" && state.splitP2Pill === "none",
    JSON.stringify(state));
  check("Finding 2c: jump target (col.jumpTargetId='jump-long') is NEVER folded",
    state.jumpLongMaxH === "none", state.jumpLongMaxH);
  check("Finding 2a: message posted < 2 min before owner's next message ('rapid-unread', 30 s) is NEVER folded",
    state.rapidUnreadMaxH === "none", state.rapidUnreadMaxH);
  check("newest agent message (46 lines) is NEVER folded",
    state.newestLongMaxH === "none", state.newestLongMaxH);
  check("side pane (.cp-root) is completely untouched",
    state.paneSplitP1MaxH === "none", state.paneSplitP1MaxH);
  check("Finding 7 & W6 join: CSS uses #message-content-<id> for folds and spacing-only rules for joins (never hides h3/avatar)",
    state.usesIdContentSelector && state.joinSpacingOnly, JSON.stringify({id: state.usesIdContentSelector, joinSpacingOnly: state.joinSpacingOnly}));

  // Finding 2b: scrolling up reveals already-folded split group with ZERO recompute and ZERO scroll jump!
  const rcBeforeScroll = await page.evaluate(() => window.plugin.recomputeCount);
  await page.evaluate(() => {
    document.querySelector("#main #chat-messages-204-split-p1").scrollIntoView({block: "center"});
    document.getElementById("main-scroller").dispatchEvent(new Event("scroll"));
  });
  await page.waitForTimeout(300);
  const rcAfterScroll = await page.evaluate(() => window.plugin.recomputeCount);
  check("Finding 2b & 8: scrolling up to folded message triggers 0 recomputes (already styled before entering view)",
    rcAfterScroll === rcBeforeScroll, JSON.stringify({rcBeforeScroll, rcAfterScroll}));

  // Clicking "Show all (N lines)" expands BOTH parts of the split group together, tightening spacing while keeping headers/subheaders untouched!
  const liBox = await page.locator("#main #chat-messages-204-split-p1").boundingBox();
  await page.mouse.click(liBox.x + 115, liBox.y + liBox.height - 14);
  await page.waitForTimeout(80);
  const afterExpandSplit = await page.evaluate(() => ({
    p1MaxH: getComputedStyle(document.querySelector("#main #message-content-split-p1")).maxHeight,
    p2Disp: getComputedStyle(document.querySelector("#main #chat-messages-204-split-p2")).display,
    p2Mt: getComputedStyle(document.querySelector("#main #chat-messages-204-split-p2")).marginTop,
    p2Subhdr: getComputedStyle(document.querySelector("#main #chat-messages-204-split-p2 .subheader_m1")).display,
  }));
  check("Finding 13 & W6: clicking 'Show all' expands entire split group; joined part tightens margin-top to 0px while keeping .subheader_m1 visible",
    afterExpandSplit.p1MaxH === "none" && afterExpandSplit.p2Disp !== "none" &&
    afterExpandSplit.p2Mt === "0px" && afterExpandSplit.p2Subhdr !== "none",
    JSON.stringify(afterExpandSplit));

  // Finding 2a (in-viewport guard): scroll to newest-long (46 lines, currently ON SCREEN!), then owner posts a reply 5 min later ->
  // even though gap >= 2 min, newest-long was IN THE VIEWPORT at the moment the fold decision first applied -> MUST NOT FOLD!
  await page.evaluate(() => { const sc = document.getElementById("main-scroller"); sc.scrollTop = sc.scrollHeight; });
  await page.evaluate(m => window.__pushMessage("204", m), mkOwner("own-4", "Replied after reading it on screen", 1300));
  await page.evaluate(m => window.__pushMessage("204", m), mkAgent("after-newest", "Acknowledged.", 1310));
  await page.waitForTimeout(300);
  const onScreenProtected = await page.evaluate(() =>
    getComputedStyle(document.querySelector("#main #message-content-newest-long")).maxHeight === "none"
  );
  check("Finding 2a: message in viewport at moment fold decision first applies is NEVER folded out from under the reader",
    onScreenProtected === true);

  // Settings wording checks
  await page.evaluate(() => window.__openSettings(true));
  const settingsText = await page.locator("#settings-body").innerText();
  check("wording: settings labels updated per review ('Only fold messages from before my last reply (recommended)', 'Fold agent messages longer than (lines)', 'Lines to keep visible when folded')",
    settingsText.includes("Only fold messages from before my last reply (recommended)") &&
    settingsText.includes("Fold agent messages longer than (lines)") &&
    settingsText.includes("Lines to keep visible when folded") &&
    !settingsText.includes("nothing you have not answered"),
    settingsText);

  check("no page errors (textFoldingViewportGapJumpTargetAndSplitFold)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function performanceRecalcCheck(browser) {
  // Finding 7 performance check:
  // 200 messages, 40 joins, 10 folds on a 12,000-element page;
  // forced style recalculation WITH vs WITHOUT #rr-dynamic; assert ratio < 1.5 and report numbers!
  const msgs = [];
  let sec = 0;
  // First 140 older messages (indices 0..139) -> outside newest 60!
  for (let i = 0; i < 140; i++) {
    msgs.push(mkAgent("old-" + i, i % 10 === 0 ? longLines(38, "Old long " + i) : "Old short msg " + i, sec));
    sec += (i % 3 === 0) ? 5 : 40;
  }
  // Newest 60 messages (indices 140..199): craft 40 joins and 10 folds + owner reply >= 2 min later!
  // 10 folded single messages (each 38 lines) spaced 20s apart, then 1 chain of 41 parts (40 joins) of short lines, then owner + newest
  // Actually let's place 10 folded messages + 40 joined continuations inside the newest 60 (indices 140..199)!
  // 10 folded single msgs (10) + 1 head + 40 joined parts (41) + 1 owner + 8 short msgs = 60 messages!
  sec += 100;
  for (let i = 0; i < 10; i++) {
    msgs.push(mkAgent("fold-" + i, longLines(38, "Folded report " + i), sec, {username: "perf-claude · 40%"}));
    sec += 25; // >15s so each is its own folded unit
  }
  msgs.push(mkAgent("join-head", "Split head message.", sec, {username: "perf-codex · 50%", authorId: "wh-2"}));
  for (let i = 0; i < 40; i++) {
    sec += 4; // <=15s so 40 joins!
    msgs.push(mkAgent("join-" + i, "Split continuation part " + i + ".", sec, {username: "perf-codex · 50%", authorId: "wh-2"}));
  }
  sec += 180; // >= 2 min after all folds
  msgs.push(mkOwner("perf-owner", "Thanks for the full report.", sec));
  for (let i = 0; i < 8; i++) {
    sec += 25;
    msgs.push(mkAgent("tail-" + i, "Short follow-up " + i + ".", sec, {username: "perf-claude · 52%"}));
  }

  const {context, page, errors} = await open(browser, {
    selected: "204",
    startAtBottom: true,
    store: {ReplyReader: {settings: {showQuestionBar: true, foldEnabled: true, joinSplitParts: true}}},
    messagesByChannel: {"204": msgs},
    wait: 220,
  });

  // Add ~12,000 realistic DOM elements (including h3, img, div, span with hashed classes) and
  // a style rule on .rr-bench-on so toggling it forces a genuine full-tree style recalculation!
  const perf = await page.evaluate(() => {
    const benchStyle = document.createElement("style");
    benchStyle.textContent = ".rr-bench-on #dom-bloat .item_x1 { padding-left: 1px; } #dom-bloat .item_x1 { padding-left: 0; }";
    document.head.appendChild(benchStyle);

    const bloat = document.getElementById("dom-bloat");
    bloat.style.cssText = "display:block;position:fixed;left:-20000px;top:0;width:400px;height:400px;overflow:hidden;";
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 2000; i++) {
      const row = document.createElement("div");
      row.className = "item_x1 container_y2";
      const h = document.createElement("h3"); h.className = "title_h3"; h.textContent = "h" + i;
      const s1 = document.createElement("span"); s1.className = "label_z3"; s1.textContent = "n" + i;
      const s2 = document.createElement("span"); s2.className = "meta_z4"; s2.textContent = "v" + i;
      const s3 = document.createElement("div"); s3.className = "inner_z5";
      const s4 = document.createElement("span"); s4.className = "badge_z6"; s4.textContent = "ok";
      s3.appendChild(s4);
      row.append(h, s1, s2, s3);
      frag.appendChild(row);
    }
    bloat.appendChild(frag);
    const totalEls = document.getElementsByTagName("*").length;

    const dynStyle = document.getElementById("rr-dynamic");
    const cssText = dynStyle ? dynStyle.textContent : "";
    const foldRules = (cssText.match(/#message-content-/g) || []).length / 2;
    const joinRules = (cssText.match(/#chat-messages-204-join-\d+:not\(\.cp-root \*\)(?=,|\s*\{)/g) || []).length;
    const oldStyled = /(?:#chat-messages-204-old-0\b|#message-content-old-0\b)/.test(cssText);

    const measurePass = runs => {
      const samples = [];
      for (let r = 0; r < runs; r++) {
        const t0 = performance.now();
        document.documentElement.classList.toggle("rr-bench-on");
        void getComputedStyle(bloat.lastChild).paddingLeft;
        void document.body.offsetHeight;
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      return samples[Math.floor(samples.length / 2)];
    };

    // Warmup & interleave A/B passes to eliminate jitter
    measurePass(4);
    const withSamples = [];
    const withoutSamples = [];
    for (let k = 0; k < 5; k++) {
      if (dynStyle) dynStyle.disabled = false;
      withSamples.push(measurePass(7));
      if (dynStyle) dynStyle.disabled = true;
      withoutSamples.push(measurePass(7));
    }
    if (dynStyle) dynStyle.disabled = false;
    withSamples.sort((a, b) => a - b);
    withoutSamples.sort((a, b) => a - b);
    const withMs = withSamples[2];
    const withoutMs = withoutSamples[2];
    const ratio = withoutMs > 0 ? withMs / withoutMs : 1;

    return {
      totalEls,
      msgCount: window.BdApi.Webpack.getStore("MessageStore").getMessages("204")._array.length,
      foldRules,
      joinRules,
      oldStyled,
      withMs: Number(withMs.toFixed(2)),
      withoutMs: Number(withoutMs.toFixed(2)),
      ratio: Number(ratio.toFixed(3)),
    };
  });

  check("Finding 7: newest-60 cap active on 200-message channel (old-0 unstyled, 40 joins & 10 folds generated)",
    perf.msgCount === 200 && !perf.oldStyled && perf.joinRules === 40 && perf.foldRules === 10,
    JSON.stringify(perf));
  check("Finding 7 perf: 12,000+ element forced style recalc ratio < 1.5 (with=" + perf.withMs + "ms, without=" + perf.withoutMs + "ms, ratio=" + perf.ratio + "x, els=" + perf.totalEls + ")",
    perf.totalEls >= 12000 && perf.ratio < 1.5, JSON.stringify(perf));
  check("no page errors (performanceRecalcCheck)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function sameObjectThrottleHiddenAndStop(browser) {
  const {context, page, errors} = await open(browser, {
    selected: "204",
    agentState: {conversations: [{channel_id: "204", kind: "thread", status: "your-turn"}]},
    messagesByChannel: {
      "204": [mkOwner("t1", "Check", 0), mkAgent("t2", "Which option?\nA) Alpha\nB) Beta", 10)],
      "999": [mkOwner("o1", "Hello", 0)],
    },
  });

  // Finding 8: MessageStore firing when selected channel's collection object is unchanged triggers 0 recomputes!
  const rc0 = await page.evaluate(() => window.plugin.recomputeCount);
  await page.evaluate(() => {
    window.__pushMessage("999", {id: "o2", channel_id: "999", content: "Chatter", author: {id: "g1", username: "bob"}, timestamp: "2026-12-02T10:01:00Z"});
    window.__emitMessageStore();
  });
  await page.waitForTimeout(300);
  check("Finding 8: same-object collection / other-channel MessageStore events trigger 0 recomputes",
    (await page.evaluate(() => window.plugin.recomputeCount)) === rc0);

  // 250 ms throttle coalesces 8 rapid edits to <= 2 recomputes
  await page.evaluate(() => {
    for (let i = 1; i <= 8; i++) {
      window.__editMessage("204", "t2", {
        content: "Stream " + i + " — Which option?\nA) Alpha\nB) Beta",
        editedTimestamp: "2026-12-02T10:02:0" + i + "Z",
      });
    }
  });
  await page.waitForTimeout(350);
  const delta = (await page.evaluate(() => window.plugin.recomputeCount)) - rc0;
  check("250 ms throttle: 8 rapid MessageStore edits coalesce to <= 2 recomputes", delta >= 1 && delta <= 2, String(delta));

  // Hidden window does 0 work; waking resumes cleanly
  await page.evaluate(() => window.__setHidden(true));
  const h0 = await page.evaluate(() => ({r: window.plugin.recomputeCount, s: window.plugin.styleWrites, q: window.plugin.qbarWrites}));
  await page.evaluate(() => {
    window.__editMessage("204", "t2", {content: "Wake?\nA) One\nB) Two\nC) Three", editedTimestamp: "2026-12-02T10:03:00Z"});
    window.plugin.tick();
  });
  await page.waitForTimeout(300);
  const h1 = await page.evaluate(() => ({r: window.plugin.recomputeCount, s: window.plugin.styleWrites, q: window.plugin.qbarWrites}));
  check("hidden window: 0 work while document.hidden", h1.r === h0.r && h1.s === h0.s && h1.q === h0.q, JSON.stringify({h0, h1}));
  await page.evaluate(() => window.__setHidden(false));
  await page.waitForTimeout(80);
  check("visibilitychange back to visible updates bar to A,B,C",
    (await page.evaluate(() => [...document.querySelectorAll(".rr-opt")].map(b => b.getAttribute("data-rr-key")).join(","))) === "A,B,C");

  // stop() cleans up everything
  await page.evaluate(() => window.plugin.stop());
  const clean = await page.evaluate(() => ({
    qbar: document.querySelectorAll(".rr-qbar-slot, .rr-qbar").length,
    dyn: document.querySelectorAll("#rr-dynamic").length,
    bd: document.querySelectorAll("#bd-style-ReplyReader").length,
    listeners: window.__listenerCount(),
    scListeners: window.__scrollerListeners.length,
    agentSubs: window.__agentStateSubs ? window.__agentStateSubs.size : 0,
    intervals: window.__activeIntervals.size,
  }));
  check("stop() removes bar, styles, store listeners, scroller listener, agent subscription, and interval",
    clean.qbar === 0 && clean.dyn === 0 && clean.bd === 0 && clean.listeners === 0 &&
    clean.scListeners === 0 && clean.agentSubs === 0 && clean.intervals === 0, JSON.stringify(clean));
  check("no page errors (sameObjectThrottleHiddenAndStop)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function finalFixesW6(browser) {
  // 1. Fresh-install defaults: showQuestionBar ON, foldEnabled OFF, joinSplitParts OFF
  const msgs = [
    mkAgent("w6-p1", longLines(20, "Long old part 1"), 0, {username: "billing-api-claude · 40%"}),
    mkAgent("w6-p2", longLines(20, "Long old part 2"), 5, {username: "billing-api-claude · 40%"}),
    mkOwner("w6-o1", "Got it, thanks.", 300),
    mkAgent("w6-q", "Ship now?\nA) Yes\nB) No", 320, {username: "billing-api-claude · 44%"}),
  ];
  const {context, page, errors} = await open(browser, {
    selected: "204",
    agentState: {conversations: [{channel_id: "204", kind: "thread", status: "your-turn"}]},
    messagesByChannel: {"204": msgs},
  });

  await page.evaluate(() => window.__openSettings(true));
  const defaults = await page.evaluate(() => ({
    qbar: document.querySelector('[data-rr-set="showQuestionBar"]').checked,
    fold: document.querySelector('[data-rr-set="foldEnabled"]').checked,
    join: document.querySelector('[data-rr-set="joinSplitParts"]').checked,
    dynCss: (document.getElementById("rr-dynamic") || {}).textContent || "",
    closeLabel: document.querySelector(".rr-close") ? document.querySelector(".rr-close").getAttribute("aria-label") : "",
  }));
  check("W6 defaults: showQuestionBar=true, foldEnabled=false, joinSplitParts=false, 0 fold/join CSS on first install",
    defaults.qbar === true && defaults.fold === false && defaults.join === false && defaults.dynCss === "",
    JSON.stringify(defaults));
  check("W6 wording: question bar close button uses 'Hide for this turn'",
    defaults.closeLabel === "Hide for this turn", JSON.stringify(defaults.closeLabel));
  await page.evaluate(() => window.__openSettings(false));

  // 2. W6 Finding 7 (w4-10): inline-edit <form> inside a message item BEFORE the real composer form
  //    must NOT hijack mainChatForm() or fool mainChatBox()!
  await page.evaluate(() => {
    const li = document.querySelector("#main #chat-messages-204-w6-o1");
    const editForm = document.createElement("form");
    editForm.id = "inline-edit-form";
    const cta = document.createElement("div");
    cta.className = "channelTextArea_edit";
    const tb = document.createElement("div");
    tb.setAttribute("role", "textbox");
    tb.setAttribute("contenteditable", "true");
    tb.textContent = ""; // empty inline edit form!
    cta.appendChild(tb);
    editForm.appendChild(cta);
    li.appendChild(editForm);
    document.getElementById("main-box").textContent = "keep my real draft";
    window.plugin.recomputeNow();
  });
  await page.locator('.rr-opt[data-rr-key="A"]').click();
  await page.waitForTimeout(80);
  const inlineRes = await page.evaluate(() => ({
    slotParentId: document.querySelector(".rr-qbar-slot") && document.querySelector(".rr-qbar-slot").parentElement
      ? document.querySelector(".rr-qbar-slot").parentElement.id : null,
    mainText: document.getElementById("main-box").textContent,
    note: document.querySelector(".rr-note.rr-note-on") ? document.querySelector(".rr-note.rr-note-on").textContent : "",
  }));
  check("W6 Finding 7 (w4-10): inline-edit <form> inside message item is skipped; bar stays in #main-form and real draft is protected",
    inlineRes.slotParentId === "main-form" && inlineRes.mainText === "keep my real draft" &&
    inlineRes.note === "Box has text: clear it to insert A",
    JSON.stringify(inlineRes));

  // 3. W6 dead-subscription fix: replacing window.__ccdmAgentState (AgentsPanel restart) re-subscribes on tick()
  const rcBeforeRestart = await page.evaluate(() => window.plugin.recomputeCount);
  const restartRes = await page.evaluate(() => {
    const newSubs = new Set();
    window.__ccdmAgentState = {
      generatedAt: "2026-12-02T10:10:00Z",
      get: id => (String(id) === "204" ? {channel_id: "204", kind: "thread", status: "your-turn"} : null),
      all: () => [{channel_id: "204", kind: "thread", status: "your-turn"}],
      subscribe: fn => { newSubs.add(fn); return () => newSubs.delete(fn); },
      emit: () => { for (const f of Array.from(newSubs)) f(); },
    };
    window.plugin.tick();
    const count = newSubs.size;
    window.__ccdmAgentState.emit();
    return {subCount: count};
  });
  await page.waitForTimeout(300);
  const rcAfterRestart = await page.evaluate(() => window.plugin.recomputeCount);
  check("W6 dead-subscription fix: ReplyReader re-subscribes when window.__ccdmAgentState is replaced on AgentsPanel restart",
    restartRes.subCount === 1 && rcAfterRestart > rcBeforeRestart,
    JSON.stringify({subCount: restartRes.subCount, rcBeforeRestart, rcAfterRestart}));

  check("no page errors (finalFixesW6)", errors.length === 0, errors.join("; "));
  await context.close();
}

async function captureShots(browser) {
  if (!process.env.SHOT_DIR) return;
  fs.mkdirSync(SHOTS, {recursive: true});

  // Shot 1: 700 px chat width with a long question and 4 wrapping options above .ap-cmdbar
  const s1Msgs = [
    mkOwner("s1-o1", "Audit the webhook retry backfill plan and list rollout options.", 0),
    mkAgent("s1-a1", [
      "I checked the queue depth across all four regions and verified idempotency keys on staging.",
      "Before I open the migration PR for the multi-tenant billing pipeline, which rollout strategy should we use for the webhook worker backfill?",
      "🇦 Dual-write into both tables for 24 hours with shadow read verification",
      "🇧 Pause incoming webhook workers for 45 seconds and migrate cleanly",
      "🇨 Backfill tenants one shard at a time using a background cursor job",
      "🇩 Keep legacy table as primary and mirror only new events for now",
    ].join("\n"), 20, {username: "billing-api-claude · 54%"}),
  ];
  const s1 = await open(browser, {
    viewport: {width: 950, height: 760}, // 250px sidebar -> exact 700px chat column!
    selected: "204",
    fakeCmdBarBefore: true,
    startAtBottom: true,
    messagesByChannel: {"204": s1Msgs},
    wait: 200,
  });
  await s1.page.screenshot({path: path.join(SHOTS, PREFIX + "01-narrow-700px-long-question-4-options.png")});
  await s1.context.close();

  // Shot 2: Folded joined split-reply group ("Show all (40 lines)", no fade in middle) + short draft note ("Box has text: clear it to insert B")
  const s2Msgs = [
    mkOwner("s2-o0", "Run the full audit across every worker.", 0),
    mkAgent("s2-p1", longLines(18, "Audit part 1 check"), 15, {username: "billing-api-claude · 44%"}),
    mkAgent("s2-p2", longLines(22, "Audit part 2 check"), 21, {username: "billing-api-claude · 44%"}),
    mkOwner("s2-o1", "Good catch. Keep going and propose fixes.", 260),
    ...Array.from({length: 7}, (_, i) => mkAgent("s2-f-" + i, "Progress check " + (i + 1) + ": verified queue consumer metrics.", 300 + i * 25)),
    mkOwner("s2-o2", "Ready for the fix options?", 600),
    mkAgent("s2-q", "Which retry policy should I ship?\n🇦 Exponential backoff with jitter\n🇧 Fixed 5 s backoff\n🇨 Dead-letter queue only", 620, {username: "billing-api-claude · 56%"}),
  ];
  const s2 = await open(browser, {
    viewport: {width: 1320, height: 800},
    selected: "204",
    fakeCmdBarBefore: true,
    pane: true,
    paneChannel: "204",
    startAtBottom: true,
    messagesByChannel: {"204": s2Msgs},
    wait: 220,
  });
  await s2.page.evaluate(() => {
    document.querySelector("#main #chat-messages-204-s2-p1").scrollIntoView({block: "start"});
    document.getElementById("main-box").textContent = "A";
  });
  await s2.page.locator('.rr-opt[data-rr-key="B"]').click();
  await s2.page.waitForTimeout(100);
  await s2.page.screenshot({path: path.join(SHOTS, PREFIX + "02-folded-split-group-and-draft-note.png")});

  // Shot 3: Settings panel with updated wording + Discord autocomplete popup cleanly on top of the question bar
  await s2.page.evaluate(() => {
    const sc = document.getElementById("main-scroller");
    sc.scrollTop = sc.scrollHeight;
    document.getElementById("main-box").textContent = "/";
    window.__showAutocomplete(true);
    window.__openSettings(true);
  });
  await s2.page.waitForTimeout(120);
  await s2.page.screenshot({path: path.join(SHOTS, PREFIX + "03-settings-and-autocomplete-over-bar.png")});
  await s2.context.close();
}

async function main() {
  staticChecks();
  shapesFixtureChecks();
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME});
  try {
    await reactionFlowAndDetection(browser);
    await layoutWrappingPinAndBootOrder(browser);
    await textFoldingViewportGapJumpTargetAndSplitFold(browser);
    await performanceRecalcCheck(browser);
    await sameObjectThrottleHiddenAndStop(browser);
    await finalFixesW6(browser);
    await captureShots(browser);
  } finally {
    await browser.close();
  }
  for (const r of results) console.log(r.filter(Boolean).join("  "));
  const fails = results.filter(r => r[0] === "FAIL").length;
  console.log(results.length + " checks, " + (fails ? fails + " FAILED" : "all passed"));
  process.exitCode = fails ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
