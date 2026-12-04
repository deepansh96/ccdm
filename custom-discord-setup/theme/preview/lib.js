"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const zlib = require("zlib");

const PREVIEW_DIR = __dirname;
const THEME_DIR = path.resolve(PREVIEW_DIR, "..");
const ALL_VIEWS = ["main", "overlays-a", "overlays-b", "panes", "settings", "dm"];

const DEFAULT_PW = "playwright-core";

function getPlaywright() {
  const pwPath = process.env.PW || DEFAULT_PW;
  return require(pwPath);
}

function getChromePath() {
  return process.env.CHROME || undefined;
}

function resolveThemes(themeArg) {
  const files = fs.readdirSync(THEME_DIR)
    .filter((f) => f.endsWith(".theme.css"))
    .sort();
  if (!themeArg || themeArg === "all") {
    return files.map((f) => ({
      name: f.replace(/\.theme\.css$/, ""),
      filePath: path.join(THEME_DIR, f),
    }));
  }
  const requested = themeArg.split(",").map((s) => s.trim()).filter(Boolean);
  return requested.map((raw) => {
    const base = raw.replace(/\.theme\.css$/, "");
    const filePath = path.join(THEME_DIR, `${base}.theme.css`);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Theme file not found: ${filePath}`);
    }
    return { name: base, filePath };
  });
}

function resolveViews(viewsArg) {
  if (!viewsArg) return ALL_VIEWS.slice();
  const list = viewsArg.split(",").map((s) => s.trim()).filter(Boolean);
  for (const v of list) {
    if (!ALL_VIEWS.includes(v)) {
      throw new Error(`Unknown view "${v}". Valid views: ${ALL_VIEWS.join(", ")}`);
    }
  }
  return list;
}

function startStaticServer(extraDirs = {}) {
  const allExtraDirs = {
    "/__cache/": path.join(PREVIEW_DIR, "cache"),
    ...extraDirs,
  };
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
  };
  function resolveContainedFile(baseDir, relPath) {
    let rootReal;
    try {
      rootReal = fs.realpathSync(baseDir);
    } catch {
      return null;
    }
    const candidate = path.resolve(rootReal, relPath);
    let fileReal;
    try {
      fileReal = fs.realpathSync(candidate);
    } catch {
      return null;
    }
    const rel = path.relative(rootReal, fileReal);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    let stat;
    try {
      stat = fs.statSync(fileReal);
    } catch {
      return null;
    }
    return stat.isFile() ? fileReal : null;
  }

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const urlObj = new URL(req.url, "http://127.0.0.1");
        let pathname;
        try {
          pathname = decodeURIComponent(urlObj.pathname);
        } catch {
          res.writeHead(400);
          res.end("Bad request");
          return;
        }
        let filePath = null;
        let matchedPrefix = false;

        for (const [prefix, dir] of Object.entries(allExtraDirs)) {
          if (pathname.startsWith(prefix)) {
            matchedPrefix = true;
            const rel = pathname.slice(prefix.length).replace(/^\/+/, "");
            filePath = resolveContainedFile(dir, rel);
            break;
          }
        }
        if (!matchedPrefix) {
          const rel = pathname.replace(/^\/+/, "") || "mock.html";
          filePath = resolveContainedFile(PREVIEW_DIR, rel);
        }

        if (!filePath) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "Content-Type": mime[ext] || "application/octet-stream" });
        fs.createReadStream(filePath).pipe(res);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function rewriteCachedAssets(cssText, baseUrl) {
  if (!cssText) return cssText;
  const cacheDir = path.join(PREVIEW_DIR, "cache");
  const manifestPath = path.join(cacheDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) return cssText;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return cssText;
  }
  let out = cssText;
  for (const [remoteUrl, localFile] of Object.entries(manifest)) {
    if (out.includes(remoteUrl) && fs.existsSync(path.join(cacheDir, localFile))) {
      out = out.split(remoteUrl).join(`${baseUrl}/__cache/${encodeURIComponent(localFile)}`);
    }
  }
  return out;
}

/**
 * Loads mock.html?view=<view>, injects the theme CSS into <head> the way
 * BetterDiscord does (as a <style> element), enforces html.theme-dark,
 * applies optional --vars override, forces :hover via CDP on [data-force-hover="true"],
 * and waits for @import stylesheets, fonts, and wallpaper images (with a strict timeout).
 */
async function loadMockWithTheme(page, cdp, { baseUrl, view, themeCss, varsCss, timeoutMs = 6000 }) {
  const effectiveCss = rewriteCachedAssets(themeCss, baseUrl);
  const effectiveVars = rewriteCachedAssets(varsCss || "", baseUrl);

  await page.goto(`${baseUrl}/mock.html?view=${encodeURIComponent(view)}`, {
    waitUntil: "domcontentloaded",
    timeout: 15000,
  });

  await page.evaluate(({ css, vars }) => {
    document.documentElement.classList.add("theme-dark");
    const style = document.createElement("style");
    style.id = "bd-theme-style";
    style.textContent = css;
    document.head.appendChild(style);

    if (vars && vars.trim()) {
      const vStyle = document.createElement("style");
      vStyle.id = "bd-vars-override";
      vStyle.textContent = `:root:root:root{${vars}}`;
      document.head.appendChild(vStyle);
    }
  }, { css: effectiveCss, vars: effectiveVars });

  // Wait for @import rules, fonts, and remote background images with a hard ceiling.
  await page.evaluate((maxMs) => {
    const deadline = Date.now() + maxMs;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const remaining = () => Math.max(0, deadline - Date.now());

    async function waitImports() {
      const styleEl = document.getElementById("bd-theme-style");
      if (!styleEl || !styleEl.sheet) return;
      const start = Date.now();
      while (Date.now() - start < remaining()) {
        try {
          const rules = Array.from(styleEl.sheet.cssRules || []);
          const imports = rules.filter((r) => r.type === CSSRule.IMPORT_RULE);
          if (imports.length === 0) break;
          const allLoaded = imports.every((r) => {
            try {
              return r.styleSheet && r.styleSheet.cssRules && r.styleSheet.cssRules.length > 0;
            } catch {
              // Cross-origin stylesheet loaded (cssRules throws SecurityError once loaded)
              return Boolean(r.styleSheet);
            }
          });
          if (allLoaded) break;
        } catch {
          break;
        }
        await sleep(80);
      }
    }

    async function waitBgImages() {
      const urls = new Set();
      const targets = [
        [document.getElementById("app-mount"), "::before"],
        [document.querySelector('[class*="bg_"]'), null],
        [document.querySelector(".user-profile-popout"), "::before"],
      ];
      for (const [el, pseudo] of targets) {
        if (!el) continue;
        const bg = getComputedStyle(el, pseudo).backgroundImage || "";
        for (const m of bg.matchAll(/url\(["']?(https?:\/\/[^"')]+)["']?\)/g)) {
          urls.add(m[1]);
        }
      }
      if (!urls.size) return;
      const loaders = [...urls].map((u) => new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve();
        img.onerror = () => resolve();
        img.src = u;
      }));
      await Promise.race([Promise.all(loaders), sleep(remaining())]);
    }

    return (async () => {
      await waitImports();
      await Promise.race([document.fonts.ready.catch(() => {}), sleep(Math.min(1500, remaining()))]);
      await waitBgImages();
      // Allow two animation frames for layout & paint to settle
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    })();
  }, timeoutMs);

  // Trigger real CSS :hover on documented forced-hover elements via CDP
  if (cdp) {
    try {
      const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
      const { nodeIds } = await cdp.send("DOM.querySelectorAll", {
        nodeId: root.nodeId,
        selector: '[data-force-hover="true"]',
      });
      for (const nodeId of nodeIds) {
        await cdp.send("CSS.forcePseudoState", {
          nodeId,
          forcedPseudoClasses: ["hover"],
        });
      }
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    } catch {
      // Ignore if node lookup fails on views without forced-hover targets
    }
  }
}

/**
 * Pure-Node minimal PNG decoder (supports 8-bit RGB and RGBA PNGs produced by Chromium).
 */
function decodePng(buf) {
  const sig = "89504e470d0a1a0a";
  if (buf.subarray(0, 8).toString("hex") !== sig) {
    throw new Error("Invalid PNG signature");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (pos < buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const data = buf.subarray(pos + 8, pos + 8 + length);
    pos += 12 + length;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth} colorType=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(width * height * 4);

  let prev = Buffer.alloc(stride);
  let cur = Buffer.alloc(stride);
  let offset = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[offset++];
    for (let i = 0; i < stride; i++) {
      const x = raw[offset++];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val;
      if (filter === 0) val = x;
      else if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        val = (x + pr) & 0xff;
      } else {
        throw new Error(`Unknown PNG filter type ${filter}`);
      }
      cur[i] = val;
    }

    const rowOut = y * width * 4;
    if (bpp === 4) {
      cur.copy(pixels, rowOut, 0, stride);
    } else {
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = rowOut + x * 4;
        pixels[d] = cur[s];
        pixels[d + 1] = cur[s + 1];
        pixels[d + 2] = cur[s + 2];
        pixels[d + 3] = 255;
      }
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }

  return { width, height, pixels };
}

module.exports = {
  PREVIEW_DIR,
  THEME_DIR,
  ALL_VIEWS,
  getPlaywright,
  getChromePath,
  resolveThemes,
  resolveViews,
  startStaticServer,
  loadMockWithTheme,
  decodePng,
};
