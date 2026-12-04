# Theme Preview Kit
1440×900 mock Discord desktop window (`mock.html`) with headless screenshot and automated contrast/layout checks.
- Views (`?view=`): `main`, `overlays-a`, `overlays-b`, `panes`, `settings`, `dm`.
- Forced hover: `[data-force-hover="true"]` triggers real `:hover` via CDP `CSS.forcePseudoState`.
- Render views + contact sheets (`--theme all` runs all themes in `theme/`, currently `FrostedGlass` only):
  `node theme/preview/render.js --theme <FrostedGlass|all> --out <dir> [--views main,overlays-a,...] [--vars '<css>']`
- Run WCAG contrast, overflow, title-bar, plugin stand-in, and hashed-selector checks:
  `node theme/preview/checks.js --theme <FrostedGlass|all> [--vars '<css>']`
- Override Playwright/Chromium paths via `PW` and `CHROME` environment variables if needed.
