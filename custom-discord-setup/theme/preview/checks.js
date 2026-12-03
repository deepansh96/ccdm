#!/usr/bin/env node
"use strict";

const fs = require("fs");
const {
  ALL_VIEWS,
  getPlaywright,
  getChromePath,
  resolveThemes,
  startStaticServer,
  loadMockWithTheme,
  decodePng,
} = require("./lib");

// Fixed list of 42 text contrast checks across views (4.5 body, 3.0 dim/secondary)
const CONTRAST_CHECKS = {
  main: [
    { id: "titlebar-text", label: "Title bar text", min: 4.5 },
    { id: "server-name", label: "Server header name", min: 4.5 },
    { id: "cat-header", label: "Channel category header", min: 3.0 },
    { id: "ch-selected", label: "Channel (selected)", min: 4.5 },
    { id: "ch-unread", label: "Channel (unread)", min: 4.5 },
    { id: "ch-read", label: "Channel (read)", min: 1.8 } /* owner decision: read rows are white at 34% */,
    { id: "ch-hover", label: "Channel (hovered)", min: 4.5 },
    { id: "ch-muted", label: "Channel (muted)", min: 1.3 } /* owner decision: muted rows white at 22% */,
    { id: "thread-read", label: "Thread (read)", min: 1.8 } /* owner decision */,
    { id: "thread-unread", label: "Thread (unread)", min: 4.5 },
    { id: "thread-selected", label: "Thread (selected)", min: 4.5 },
    { id: "user-name", label: "User area username", min: 4.5 },
    { id: "user-status", label: "User area status", min: 3.0 },
    { id: "channel-title", label: "Channel header title", min: 4.5 },
    { id: "msg-author", label: "Message author", min: 4.5 },
    { id: "msg-time", label: "Message timestamp", min: 3.0 },
    { id: "msg-body", label: "Message body text", min: 4.5 },
    { id: "inline-code", label: "Inline code", min: 4.5 },
    { id: "code-block", label: "Code block text", min: 4.5 },
    { id: "embed-title", label: "Embed title", min: 4.5 },
    { id: "embed-desc", label: "Embed description", min: 4.5 },
    { id: "mention-pill", label: "Mention pill", min: 4.5 },
    { id: "input-placeholder", label: "Message box placeholder", min: 3.0 },
    { id: "member-online", label: "Member name (online)", min: 4.5 },
    { id: "member-selected", label: "Member name (selected)", min: 4.5 },
  ],
  "overlays-a": [
    { id: "popout-name", label: "User popout name", min: 4.5 },
    { id: "popout-bio", label: "User popout bio", min: 4.5 },
    { id: "tooltip-text", label: "Tooltip text", min: 4.5 },
    { id: "menu-item", label: "Menu item (default)", min: 4.5 },
    { id: "menu-focused", label: "Menu item (focused)", min: 4.5 },
    { id: "menu-danger-focused", label: "Menu item (danger focused)", min: 4.5 },
    { id: "notice-text", label: "Notice bar text", min: 4.5 },
  ],
  "overlays-b": [
    { id: "modal-title", label: "Modal title", min: 4.5 },
    { id: "modal-body", label: "Modal body text", min: 4.5 },
    { id: "modal-btn-primary", label: "Modal primary button", min: 4.5 },
    { id: "modal-btn-danger", label: "Modal danger button", min: 4.5 },
    { id: "qs-selected", label: "Quick switcher selected", min: 4.5 },
  ],
  settings: [
    { id: "settings-nav-selected", label: "Settings nav (selected)", min: 4.5 },
    { id: "settings-label", label: "Settings option label", min: 4.5 },
    { id: "settings-btn-primary", label: "Settings primary button", min: 4.5 },
  ],
  dm: [
    { id: "dm-selected", label: "DM list (selected)", min: 4.5 },
    { id: "friends-tab-active", label: "Friends active tab", min: 4.5 },
  ],
};

function parseArgs(argv) {
  const args = { theme: null, vars: "" };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--theme") args.theme = argv[++i];
    else if (k === "--vars") args.vars = argv[++i];
    else if (k === "-h" || k === "--help") {
      console.log("Usage: node theme/preview/checks.js --theme <FileBaseName|all> [--vars '<css>']");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${k}`);
    }
  }
  if (!args.theme) {
    throw new Error("--theme <FileBaseName|all> is required.");
  }
  return args;
}

function srgbToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function relLuminance(r, g, b) {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(fg, bg) {
  const l1 = relLuminance(fg[0], fg[1], fg[2]);
  const l2 = relLuminance(bg[0], bg[1], bg[2]);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function alphaOver(fg, bg) {
  const a = fg[3];
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
  ];
}

function rgbHex(rgb) {
  return "#" + rgb.slice(0, 3).map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
}

function sampleMedianBg(png, rect) {
  const x0 = Math.max(0, Math.min(png.width - 1, Math.floor(rect.left + 1)));
  const x1 = Math.max(x0, Math.min(png.width - 1, Math.ceil(rect.right - 1)));
  const y0 = Math.max(0, Math.min(png.height - 1, Math.floor(rect.top + 1)));
  const y1 = Math.max(y0, Math.min(png.height - 1, Math.ceil(rect.bottom - 1)));
  const rs = [], gs = [], bs = [];
  const cols = 5;
  const rows = 3;
  for (let r = 0; r < rows; r++) {
    const y = Math.round(y0 + ((y1 - y0) * (r + 0.5)) / rows);
    for (let c = 0; c < cols; c++) {
      const x = Math.round(x0 + ((x1 - x0) * (c + 0.5)) / cols);
      const idx = (y * png.width + x) * 4;
      rs.push(png.pixels[idx]);
      gs.push(png.pixels[idx + 1]);
      bs.push(png.pixels[idx + 2]);
    }
  }
  const med = (arr) => {
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)];
  };
  return [med(rs), med(gs), med(bs)];
}

function checkHashedSelectors(cssText) {
  // Strip block comments, url(...), and string literals before scanning selectors
  const cleaned = cssText
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/url\([^)]*\)/gi, "url()")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
  const matches = cleaned.match(/\.[a-zA-Z]+_[a-zA-Z0-9]{6}\b/g) || [];
  const unique = [...new Set(matches)];
  return {
    pass: unique.length === 0,
    detail: unique.length === 0 ? "0 hashed selectors" : `found ${unique.length}: ${unique.slice(0, 5).join(", ")}`,
  };
}

async function collectContrastTargets(page, checkDefs) {
  return page.evaluate((defs) => {
    // Use an offscreen canvas to normalize any CSS color (oklab, hsl, color-mix, rgb, etc.) to RGBA
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    function parseCssColor(str) {
      if (!str || str === "transparent" || str === "rgba(0, 0, 0, 0)") return [0, 0, 0, 0];
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000000";
      ctx.fillStyle = str;
      // Extract alpha via canvas fill on white vs black if needed, or read rgba
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = str;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    }

    function effectiveOpacity(el) {
      let op = 1;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        op *= parseFloat(getComputedStyle(cur).opacity || "1");
        cur = cur.parentElement;
      }
      return op;
    }

    function compositeAncestorBg(el) {
      const layers = [];
      let needsPixelSample = false;
      let cur = el;
      let hitOpaque = false;
      while (cur && cur.nodeType === 1) {
        const cs = getComputedStyle(cur);
        if (cs.backgroundImage && cs.backgroundImage !== "none") needsPixelSample = true;
        if (cs.backdropFilter && cs.backdropFilter !== "none") needsPixelSample = true;
        const beforeCs = getComputedStyle(cur, "::before");
        if (beforeCs.content && beforeCs.content !== "none" && beforeCs.content !== "normal") {
          const bBg = parseCssColor(beforeCs.backgroundColor);
          if (bBg[3] > 0 || (beforeCs.backgroundImage && beforeCs.backgroundImage !== "none")) {
            needsPixelSample = true;
          }
        }
        const rgba = parseCssColor(cs.backgroundColor);
        const op = parseFloat(cs.opacity || "1");
        rgba[3] *= op;
        if (rgba[3] > 0) layers.push(rgba);
        if (rgba[3] >= 0.995 && !needsPixelSample) {
          hitOpaque = true;
          break;
        }
        cur = cur.parentElement;
      }
      // If ancestors never reached an opaque solid layer, check sibling app backdrop (.bg_*)
      if (!hitOpaque && !needsPixelSample) {
        const bgEl = document.querySelector('#app-mount [class*="bg_"]');
        if (bgEl) {
          const bcs = getComputedStyle(bgEl);
          const b1 = getComputedStyle(bgEl, "::before");
          const b2 = getComputedStyle(bgEl, "::after");
          if (
            (bcs.backgroundImage && bcs.backgroundImage !== "none") ||
            (b1.backgroundImage && b1.backgroundImage !== "none") ||
            (b2.backgroundImage && b2.backgroundImage !== "none")
          ) {
            needsPixelSample = true;
          }
        }
      }
      // Composite bottom-up over #000
      let acc = [0, 0, 0];
      for (let i = layers.length - 1; i >= 0; i--) {
        const l = layers[i];
        const a = l[3];
        acc = [
          Math.round(l[0] * a + acc[0] * (1 - a)),
          Math.round(l[1] * a + acc[1] * (1 - a)),
          Math.round(l[2] * a + acc[2] * (1 - a)),
        ];
      }
      return { cssBg: acc, needsPixelSample };
    }

    function textRect(el) {
      const range = document.createRange();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node;
      let firstText = null;
      while ((node = walker.nextNode())) {
        if (node.textContent && node.textContent.trim().length > 0) {
          firstText = node;
          break;
        }
      }
      if (firstText) {
        range.selectNodeContents(firstText);
        const r = range.getBoundingClientRect();
        if (r.width > 1 && r.height > 1) {
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        }
      }
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    }

    return defs.map((d) => {
      const el = document.querySelector(`[data-check="${d.id}"]`);
      if (!el) return { id: d.id, missing: true };
      const cs = getComputedStyle(el);
      const fg = parseCssColor(cs.color);
      const op = effectiveOpacity(el);
      fg[3] = fg[3] * op;
      const rect = textRect(el);
      const { cssBg, needsPixelSample } = compositeAncestorBg(el);
      return {
        id: d.id,
        missing: false,
        fg,
        cssBg,
        needsPixelSample,
        rect,
      };
    });
  }, checkDefs);
}

async function checkHorizontalOverflow(page) {
  return page.evaluate(() => {
    const sw = document.documentElement.scrollWidth;
    const offenders = [];
    const all = document.querySelectorAll("#app-mount *");
    for (const el of all) {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (r.right > 1441.5 || r.left < -1.5) {
        // Ignore if clipped by an ancestor with overflow hidden/auto/scroll
        let clipped = false;
        let p = el.parentElement;
        while (p && p !== document.documentElement) {
          const pcs = getComputedStyle(p);
          if (/(hidden|auto|scroll|clip)/.test(pcs.overflowX || pcs.overflow)) {
            const pr = p.getBoundingClientRect();
            if (pr.left >= -1.5 && pr.right <= 1441.5) {
              clipped = true;
              break;
            }
          }
          p = p.parentElement;
        }
        if (!clipped) {
          offenders.push(`${el.tagName.toLowerCase()}.${String(el.className || "").split(/\s+/)[0]} [${Math.round(r.left)}..${Math.round(r.right)}]`);
        }
      }
    }
    return {
      pass: sw <= 1440 && offenders.length === 0,
      detail: sw <= 1440 && offenders.length === 0
        ? `scrollWidth=${sw}`
        : `scrollWidth=${sw} offenders=${offenders.slice(0, 3).join("; ")}`,
    };
  });
}

async function checkTitleBar(page) {
  return page.evaluate(() => {
    const bar = document.querySelector('[data-check-bar="titlebar"]');
    if (!bar) return { pass: false, detail: "title bar missing" };
    const r = bar.getBoundingClientRect();
    const h = Math.round(r.height);
    const probes = [
      [Math.round(r.left + r.width * 0.5), Math.round(r.top + r.height * 0.5)],
      [Math.round(r.left + 88), Math.round(r.top + r.height * 0.5)],
    ];
    const covered = [];
    for (const [x, y] of probes) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || !bar.contains(hit)) {
        covered.push(`(${x},${y})->${hit ? hit.className : "null"}`);
      }
    }
    const ok = h === 32 && r.top >= -1 && r.top <= 2 && covered.length === 0;
    return {
      pass: ok,
      detail: ok ? `height=${h}px top=${Math.round(r.top)}px uncovered` : `height=${h}px top=${Math.round(r.top)}px covered=[${covered.join(", ")}]`,
    };
  });
}

async function checkPluginStandIns(page, pluginIds) {
  return page.evaluate((ids) => {
    return ids.map((id) => {
      const el = document.querySelector(`[data-plugin="${id}"]`);
      if (!el) return { id, pass: false, detail: "missing" };
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const inBounds = r.width >= 8 && r.height >= 8 && r.left >= 0 && r.top >= 0 && r.right <= 1440.5 && r.bottom <= 900.5;
      const visible = cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05;
      const cx = Math.min(1439, Math.max(0, r.left + r.width / 2));
      const cy = Math.min(899, Math.max(0, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      const uncovered = Boolean(hit && (el === hit || el.contains(hit)));
      const pass = inBounds && visible && uncovered;
      return {
        id,
        pass,
        detail: pass
          ? `${Math.round(r.width)}x${Math.round(r.height)} @(${Math.round(r.left)},${Math.round(r.top)})`
          : `rect=${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)} hit=${hit ? String(hit.className).slice(0, 30) : "null"}`,
      };
    });
  }, pluginIds);
}

function padRight(str, len) {
  const s = String(str);
  return s.length >= len ? s : s + " ".repeat(len - s.length);
}

async function main() {
  const args = parseArgs(process.argv);
  const themes = resolveThemes(args.theme);
  const { chromium } = getPlaywright();
  const server = await startStaticServer();
  let browser = null;

  let grandTotal = 0;
  let grandFailed = 0;
  const themeSummaries = [];

  try {
    browser = await chromium.launch({
      executablePath: getChromePath(),
      headless: true,
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");

    for (const theme of themes) {
      const themeCss = fs.readFileSync(theme.filePath, "utf8");
      const rows = [];

      // 1. Static check: no hashed-suffix class selectors in the theme file
      const hashRes = checkHashedSelectors(themeCss);
      rows.push({
        status: hashRes.pass ? "PASS" : "FAIL",
        view: "css",
        check: "no-hashed-selectors",
        detail: hashRes.detail,
      });

      // 2. Per-view live DOM, layout, plugin, and contrast checks
      for (const view of ALL_VIEWS) {
        await loadMockWithTheme(page, cdp, {
          baseUrl: server.baseUrl,
          view,
          themeCss,
          varsCss: args.vars,
          timeoutMs: 6000,
        });

        // Horizontal overflow check on every view
        const ov = await checkHorizontalOverflow(page);
        rows.push({
          status: ov.pass ? "PASS" : "FAIL",
          view,
          check: "no-horizontal-overflow",
          detail: ov.detail,
        });

        if (view === "main") {
          const tb = await checkTitleBar(page);
          rows.push({
            status: tb.pass ? "PASS" : "FAIL",
            view,
            check: "titlebar-32px-uncovered",
            detail: tb.detail,
          });

          const mainPlugins = [
            "cp-sidebar-toggle",
            "pp-button",
            "dc-btn-1",
            "dc-btn-2",
            "dc-btn-3",
            "dc-btn-4",
            "dc-btn-5",
            "pc-chip-1",
            "pc-chip-2",
            "pc-chip-3",
          ];
          const pRes = await checkPluginStandIns(page, mainPlugins);
          for (const r of pRes) {
            rows.push({
              status: r.pass ? "PASS" : "FAIL",
              view,
              check: `plugin:${r.id}`,
              detail: r.detail,
            });
          }
        }

        if (view === "panes") {
          const pRes = await checkPluginStandIns(page, ["cp-pane"]);
          for (const r of pRes) {
            rows.push({
              status: r.pass ? "PASS" : "FAIL",
              view,
              check: `plugin:${r.id}`,
              detail: r.detail,
            });
          }
        }

        // Contrast checks for this view
        const cDefs = CONTRAST_CHECKS[view] || [];
        if (cDefs.length > 0) {
          const info = await collectContrastTargets(page, cDefs);
          const needsAnySample = info.some((x) => !x.missing && x.needsPixelSample);
          let bgPng = null;
          if (needsAnySample) {
            await page.evaluate(() => {
              const st = document.createElement("style");
              st.id = "chk-hide-text";
              st.textContent = "[data-check], [data-check] * { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; }";
              document.head.appendChild(st);
            });
            await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
            const buf = await page.screenshot({ type: "png" });
            bgPng = decodePng(buf);
            await page.evaluate(() => {
              const st = document.getElementById("chk-hide-text");
              if (st) st.remove();
            });
          }

          for (let i = 0; i < cDefs.length; i++) {
            const def = cDefs[i];
            const item = info[i];
            if (!item || item.missing) {
              rows.push({
                status: "FAIL",
                view,
                check: `contrast:${def.id}`,
                detail: "element missing",
              });
              continue;
            }
            const bgRgb = (item.needsPixelSample && bgPng)
              ? sampleMedianBg(bgPng, item.rect)
              : item.cssBg;
            const fgRgb = alphaOver(item.fg, bgRgb);
            const ratio = contrastRatio(fgRgb, bgRgb);
            const pass = ratio >= def.min;
            const src = item.needsPixelSample && bgPng ? "px" : "css";
            rows.push({
              status: pass ? "PASS" : "FAIL",
              view,
              check: `contrast:${def.id}`,
              detail: `${ratio.toFixed(2)}:1 (min ${def.min.toFixed(1)}) fg=${rgbHex(fgRgb)} bg=${rgbHex(bgRgb)} [${src}]`,
            });
          }
        }
      }

      const failed = rows.filter((r) => r.status === "FAIL").length;
      grandTotal += rows.length;
      grandFailed += failed;
      themeSummaries.push({ name: theme.name, total: rows.length, failed });

      console.log(`\n=== ${theme.name} ===`);
      console.log(`${padRight("STATUS", 7)} ${padRight("VIEW", 11)} ${padRight("CHECK", 31)} DETAIL`);
      console.log("-".repeat(92));
      for (const r of rows) {
        console.log(`${padRight(r.status, 7)} ${padRight(r.view, 11)} ${padRight(r.check, 31)} ${r.detail}`);
      }
      console.log(`${theme.name}: ${rows.length} checks, ${failed} failed`);
    }

    await context.close();
  } finally {
    if (browser) await browser.close();
    await server.close();
  }

  if (themeSummaries.length > 1) {
    console.log("\n=== SUMMARY ===");
    for (const s of themeSummaries) {
      console.log(`${padRight(s.name, 32)} ${s.total} checks, ${s.failed} failed`);
    }
  }
  console.log(`${grandTotal} checks, ${grandFailed} failed`);
  process.exit(grandFailed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err.stack || err.message || String(err));
  process.exit(1);
});
