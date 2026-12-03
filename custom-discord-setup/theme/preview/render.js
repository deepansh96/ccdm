#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const {
  getPlaywright,
  getChromePath,
  resolveThemes,
  resolveViews,
  startStaticServer,
  loadMockWithTheme,
} = require("./lib");

function parseArgs(argv) {
  const args = { theme: null, out: null, views: null, vars: "" };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--theme") args.theme = argv[++i];
    else if (k === "--out") args.out = argv[++i];
    else if (k === "--views") args.views = argv[++i];
    else if (k === "--vars") args.vars = argv[++i];
    else if (k === "-h" || k === "--help") {
      console.log("Usage: node theme/preview/render.js --theme <FileBaseName|all> --out <dir> [--views main,overlays-a,...] [--vars '<css>']");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${k}`);
    }
  }
  if (!args.theme || !args.out) {
    throw new Error("Both --theme and --out are required.");
  }
  return args;
}

async function buildContactSheet(contactPage, { themeName, shotInfos, outPath, baseUrl }) {
  const cols = Math.min(3, Math.max(1, shotInfos.length));
  const rows = Math.ceil(shotInfos.length / cols);
  const tileW = 480;
  const tileH = 300;
  const pad = 16;
  const labelH = 26;
  const headerH = 44;
  const sheetW = cols * tileW + (cols + 1) * pad;
  const sheetH = headerH + rows * (tileH + labelH) + (rows + 1) * pad;

  const tilesHtml = shotInfos.map((s) => `
    <div class="tile">
      <div class="frame"><img src="${baseUrl}/__out/${encodeURIComponent(s.fileName)}" width="${tileW}" height="${tileH}"></div>
      <div class="label">${s.view}</div>
    </div>
  `).join("");

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0;
    width: ${sheetW}px; height: ${sheetH}px; overflow: hidden;
    background: #0d1016; color: #e2e8f0;
    font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  }
  .hdr {
    height: ${headerH}px; padding: 0 ${pad}px;
    display: flex; align-items: center; justify-content: space-between;
    border-bottom: 1px solid rgba(255,255,255,0.08);
    font-size: 16px; font-weight: 700;
  }
  .sub { font-size: 12px; font-weight: 500; color: #94a3b8; }
  .grid {
    padding: ${pad}px;
    display: grid;
    grid-template-columns: repeat(${cols}, ${tileW}px);
    gap: ${pad}px;
  }
  .tile { display: flex; flex-direction: column; }
  .frame {
    width: ${tileW}px; height: ${tileH}px;
    border: 1px solid rgba(255,255,255,0.14);
    border-radius: 6px; overflow: hidden; background: #000;
  }
  .frame img { display: block; width: ${tileW}px; height: ${tileH}px; }
  .label {
    height: ${labelH}px; display: flex; align-items: center;
    font-size: 12.5px; font-weight: 600; color: #cbd5e1;
    padding-left: 2px;
  }
</style>
</head>
<body>
  <div class="hdr">
    <span>${themeName}</span>
    <span class="sub">${shotInfos.length} views · 1440×900</span>
  </div>
  <div class="grid">${tilesHtml}</div>
</body>
</html>`;

  await contactPage.setViewportSize({ width: sheetW, height: sheetH });
  await contactPage.setContent(html, { waitUntil: "load" });
  await contactPage.evaluate(async () => {
    const imgs = Array.from(document.images);
    await Promise.all(imgs.map((img) => img.complete ? Promise.resolve() : new Promise((r) => { img.onload = r; img.onerror = r; })));
  });
  await contactPage.screenshot({ path: outPath });
}

async function main() {
  const args = parseArgs(process.argv);
  const themes = resolveThemes(args.theme);
  const views = resolveViews(args.views);
  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  const { chromium } = getPlaywright();
  const server = await startStaticServer({ "/__out/": outDir });
  let browser = null;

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
    const contactPage = await context.newPage();

    for (const theme of themes) {
      const themeCss = fs.readFileSync(theme.filePath, "utf8");
      const shotInfos = [];
      for (const view of views) {
        await loadMockWithTheme(page, cdp, {
          baseUrl: server.baseUrl,
          view,
          themeCss,
          varsCss: args.vars,
          timeoutMs: 6000,
        });
        const fileName = `${theme.name}-${view}.png`;
        const filePath = path.join(outDir, fileName);
        await page.screenshot({ path: filePath });
        shotInfos.push({ view, fileName, filePath });
        console.log(`Rendered ${filePath}`);
      }
      const contactPath = path.join(outDir, `${theme.name}-contact.png`);
      await buildContactSheet(contactPage, {
        themeName: theme.name,
        shotInfos,
        outPath: contactPath,
        baseUrl: server.baseUrl,
      });
      console.log(`Contact  ${contactPath}`);
    }

    await context.close();
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error(err.stack || err.message || String(err));
  process.exit(1);
});
