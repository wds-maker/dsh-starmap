/**
 * dsh-starmap · 意识海页面外壳
 *
 * 一份 HTML 两用：
 *   - 导出（starmap_viz）：数据与引擎全部内联，双击就能开，不联网
 *   - 实时（DSH 浮窗 / 浏览器标签）：只内联应用层，引擎与数据走插件自己的 /api 路由
 *
 * 两用是为了不让「导出的样子」和「DSH 里看到的样子」漂移。
 * 任何布局改动只改这一个文件，两条路径同时生效。
 *
 * @module dsh-starmap/page
 */

import { readFileSync } from 'node:fs';

const APP_SRC_URL = new URL('./app.js', import.meta.url);
const GALAXY_SRC_URL = new URL('./galaxy.js', import.meta.url);

function readLocal(url) {
  try {
    return readFileSync(url, 'utf8');
  } catch {
    return '';
  }
}

/** 把要嵌进 <script> 的 JSON 弄安全：避免出现 </script> 和行分隔符。 */
function embedJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028|\u2029/g, '');
}

function escHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const STYLE = `
  :root {
    color-scheme: dark;
    --ink: #e8eeff;
    --dim: rgba(186, 202, 242, 0.62);
    --dimmer: rgba(158, 178, 224, 0.42);
    --glass: rgba(9, 14, 30, 0.62);
    --glass-2: rgba(14, 20, 40, 0.72);
    --edge: rgba(120, 160, 255, 0.16);
    --accent: #7fb2ff;
    --warm: #ffb46b;
    --mono: ui-monospace, "Cascadia Mono", "Segoe UI Mono", Consolas, monospace;
    --sans: ui-sans-serif, "Segoe UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; overflow: hidden; background: #04060f; color: var(--ink);
    font-family: var(--sans); -webkit-font-smoothing: antialiased;
  }
  body::before {
    content: ''; position: fixed; inset: 0; pointer-events: none; z-index: 0;
    background:
      radial-gradient(120% 90% at 50% 38%, rgba(16, 28, 68, 0.40), rgba(4, 6, 15, 0) 60%),
      radial-gradient(70% 58% at 80% 90%, rgba(40, 22, 66, 0.30), rgba(4, 6, 15, 0) 72%);
  }
  #gl, #fx { position: fixed; inset: 0; display: block; z-index: 1; }
  #gl { width: 100%; height: 100%; cursor: grab; }
  #gl:active { cursor: grabbing; }
  #fx { pointer-events: none; }

  #hud { position: fixed; inset: 0; z-index: 3; pointer-events: none; }
  #hud > * { pointer-events: auto; }

  .glass {
    background: linear-gradient(180deg, var(--glass-2), var(--glass));
    border: 1px solid var(--edge);
    border-radius: 16px;
    box-shadow: 0 20px 60px -28px rgba(0, 0, 0, 0.95), inset 0 1px 0 rgba(255, 255, 255, 0.045);
    backdrop-filter: blur(18px) saturate(135%);
    -webkit-backdrop-filter: blur(18px) saturate(135%);
  }

  /* ── 标题块 ── */
  #brand { position: fixed; left: 30px; top: 24px; max-width: 46vw; text-shadow: 0 2px 24px rgba(2, 6, 20, 0.9); }
  #brand .eyebrow {
    font-size: 10px; letter-spacing: 0.34em; text-transform: uppercase;
    color: rgba(142, 172, 232, 0.6); font-weight: 600;
  }
  #brand h1 {
    margin: 6px 0 8px; font-size: 27px; font-weight: 600; letter-spacing: 0.16em;
    color: #f2f6ff; text-shadow: 0 0 28px rgba(110, 160, 255, 0.45);
  }
  #brand .stats { font-family: var(--mono); font-size: 11.5px; color: var(--dim); letter-spacing: 0.04em; }
  #brand .stats b { color: #dce7ff; font-weight: 600; }
  #brand .stats i { font-style: normal; padding: 0 7px; color: rgba(140, 165, 220, 0.4); }
  #brand .stats .fps { color: rgba(140, 170, 230, 0.5); }

  /* ── 视图切换 ── */
  #views {
    position: fixed; left: 50%; top: 24px; transform: translateX(-50%);
    display: flex; gap: 4px; padding: 4px; border-radius: 999px;
  }
  #views[hidden] { display: none; }
  #views button {
    appearance: none; border: 0; background: transparent; color: var(--dim);
    font-family: var(--sans); font-size: 12px; letter-spacing: 0.08em;
    padding: 7px 18px; border-radius: 999px; cursor: pointer; transition: all 0.22s ease;
  }
  #views button:hover { color: #dce7ff; background: rgba(120, 160, 255, 0.08); }
  #views button.on {
    color: #fff; background: linear-gradient(180deg, rgba(84, 128, 255, 0.42), rgba(60, 96, 220, 0.3));
    box-shadow: 0 0 0 1px rgba(130, 170, 255, 0.32) inset, 0 6px 22px -10px rgba(90, 140, 255, 0.9);
  }

  /* ── 工作区 / 会话选项栏 ── */
  #picker {
    position: fixed; left: 50%; top: 78px; transform: translateX(-50%);
    display: flex; align-items: center; gap: 14px; padding: 8px 14px;
    z-index: 4; max-width: min(860px, calc(100vw - 48px));
  }
  #picker[hidden] { display: none; }
  #picker label {
    display: flex; align-items: center; gap: 7px; min-width: 0;
    font-size: 11px; letter-spacing: 0.06em; color: var(--dim); white-space: nowrap;
  }
  #picker select {
    appearance: none; -webkit-appearance: none;
    max-width: 300px; min-width: 132px; padding: 5px 24px 5px 9px;
    border: 1px solid rgba(120, 160, 255, 0.22); border-radius: 9px;
    background: rgba(10, 16, 34, 0.8)
      url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='10' height='6'><path d='M1 1l4 4 4-4' stroke='%237fb2ff' fill='none' stroke-width='1.4'/></svg>")
      no-repeat right 8px center;
    color: #dce7ff; font-family: var(--sans); font-size: 11.5px; letter-spacing: 0.02em;
    outline: none; cursor: pointer; text-overflow: ellipsis;
  }
  #picker select:hover { border-color: rgba(140, 180, 255, 0.4); }
  #picker select:disabled { opacity: 0.42; cursor: default; }
  #picker option { background: #0b1226; color: #dce7ff; }

  /* ── 心境 ── */
  #mood {
    position: fixed; right: 30px; top: 24px; display: flex; align-items: center; gap: 12px;
    padding: 10px 16px 10px 12px; --mood-rgb: 178, 196, 255;
  }
  #mood::after {
    content: ''; position: absolute; left: 0; top: 12px; bottom: 12px; width: 2px; border-radius: 2px;
    background: linear-gradient(180deg, rgba(var(--mood-rgb), 0.9), rgba(var(--mood-rgb), 0.05));
  }
  #compass { width: 52px; height: 52px; opacity: 0.9; }
  #mood .mood-label { font-size: 13.5px; font-weight: 600; letter-spacing: 0.1em; color: rgb(var(--mood-rgb)); }
  #mood .mood-sub { font-family: var(--mono); font-size: 10.5px; color: var(--dimmer); margin-top: 3px; }

  /* ── 信息卡 ── */
  #card {
    position: fixed; right: 30px; top: 104px; width: 306px; padding: 18px 18px 16px;
    opacity: 0; transform: translateX(14px) scale(0.98); transform-origin: 100% 0;
    transition: opacity 0.34s ease, transform 0.34s cubic-bezier(0.16, 1, 0.3, 1);
    pointer-events: none; --node-rgb: 178, 196, 255;
  }
  #card.on { opacity: 1; transform: none; pointer-events: auto; }
  #card .x {
    position: absolute; right: 10px; top: 8px; appearance: none; border: 0; background: transparent;
    color: var(--dimmer); font-size: 18px; line-height: 1; cursor: pointer; padding: 6px;
  }
  #card .x:hover { color: #fff; }
  #card .eyebrow { font-size: 9.5px; letter-spacing: 0.26em; text-transform: uppercase; color: rgba(142, 172, 232, 0.6); font-weight: 600; }
  #card .card-text {
    margin: 9px 0 14px; font-size: 13.5px; line-height: 1.78; color: #e7eeff;
    display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical;
    overflow: hidden; text-shadow: 0 1px 12px rgba(0, 0, 0, 0.6);
  }
  #card .kv-row { display: flex; justify-content: space-between; gap: 12px; font-size: 11.5px; padding: 4px 0; border-bottom: 1px dashed rgba(120, 160, 255, 0.09); }
  #card .kv-row span { color: var(--dimmer); letter-spacing: 0.04em; }
  #card .kv-row b { font-family: var(--mono); font-weight: 500; color: #cfdbf8; }
  #card .kv-row.warn b { color: rgba(255, 190, 140, 0.85); }
  #card .card-curve { margin-top: 12px; }
  #card .curve-svg { width: 100%; height: 46px; display: block; }
  #card .curve-note { font-size: 9.5px; color: rgba(150, 172, 220, 0.42); margin-top: 4px; letter-spacing: 0.03em; }
  #card .card-path { margin-top: 12px; }
  #card .path-title { font-size: 10.5px; letter-spacing: 0.06em; color: rgba(160, 182, 232, 0.62); margin-bottom: 7px; }
  #card .path-title.dim { color: rgba(150, 172, 220, 0.36); margin-bottom: 0; }
  #card .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  #card .chip {
    font-size: 10.5px; padding: 3px 9px; border-radius: 999px; color: #d3ddfa;
    background: rgba(120, 160, 255, 0.1); border: 1px solid rgba(120, 160, 255, 0.2);
  }

  /* ── 图例 ── */
  #legend { position: fixed; left: 30px; bottom: 26px; width: 226px; text-shadow: 0 2px 14px rgba(2, 6, 20, 0.9); }
  #legend .ramp {
    height: 5px; border-radius: 4px;
    background: linear-gradient(90deg, rgb(34, 86, 255), rgb(78, 176, 255) 32%, rgb(178, 196, 255) 52%, rgb(255, 186, 104) 78%, rgb(255, 116, 78));
    box-shadow: 0 0 16px rgba(110, 160, 255, 0.45);
  }
  #legend .ramp-words { display: flex; justify-content: space-between; font-size: 10px; color: var(--dimmer); margin-top: 7px; letter-spacing: 0.08em; }
  #legend .legend-note { font-size: 10px; color: rgba(150, 172, 220, 0.4); margin-top: 8px; letter-spacing: 0.04em; }

  /* ── 时间轴 ── */
  #tl {
    position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
    display: flex; align-items: center; gap: 14px; padding: 11px 16px; border-radius: 999px;
    width: min(560px, 58vw);
  }
  #tl .tl-date { font-family: var(--mono); font-size: 11px; color: #cfdbf8; min-width: 62px; text-align: center; letter-spacing: 0.05em; }
  #tl input[type='range'] {
    flex: 1; -webkit-appearance: none; appearance: none; height: 3px; border-radius: 3px;
    background: linear-gradient(90deg, rgba(96, 140, 255, 0.55), rgba(255, 190, 120, 0.5));
    outline: none; cursor: pointer;
  }
  #tl input[type='range']::-webkit-slider-thumb {
    -webkit-appearance: none; width: 12px; height: 12px; border-radius: 50%; background: #eaf1ff;
    box-shadow: 0 0 0 3px rgba(120, 160, 255, 0.22), 0 0 16px rgba(120, 160, 255, 0.85); cursor: pointer;
  }
  #tl input[type='range']::-moz-range-thumb {
    width: 12px; height: 12px; border: 0; border-radius: 50%; background: #eaf1ff;
    box-shadow: 0 0 0 3px rgba(120, 160, 255, 0.22), 0 0 16px rgba(120, 160, 255, 0.85);
  }
  #tl button {
    appearance: none; border: 1px solid rgba(120, 160, 255, 0.24); background: rgba(120, 160, 255, 0.08);
    color: #cfdbf8; font-family: var(--sans); font-size: 11px; letter-spacing: 0.06em;
    padding: 6px 13px; border-radius: 999px; cursor: pointer; transition: all 0.2s ease; white-space: nowrap;
  }
  #tl button:hover { background: rgba(120, 160, 255, 0.18); color: #fff; }

  /* ── 提示 ── */
  #hint {
    position: fixed; right: 30px; bottom: 26px; text-align: right; line-height: 1.85;
    font-size: 10.5px; color: rgba(150, 172, 220, 0.44); letter-spacing: 0.04em;
    text-shadow: 0 2px 14px rgba(2, 6, 20, 0.9);
  }
  #hint b {
    font-family: var(--mono); font-weight: 600; color: rgba(206, 220, 250, 0.8);
    border: 1px solid rgba(120, 160, 255, 0.2); border-radius: 4px; padding: 0 4px; margin: 0 1px;
  }

  /* ── 顶部横幅 ── */
  #banner {
    position: fixed; left: 50%; top: 132px; transform: translate(-50%, -8px);
    padding: 7px 18px; border-radius: 999px; font-size: 11.5px; letter-spacing: 0.06em;
    color: #dbe6ff; background: rgba(10, 16, 34, 0.78); border: 1px solid var(--edge);
    opacity: 0; visibility: hidden; transition: opacity 0.3s ease, transform 0.3s ease, visibility 0s 0.3s;
    pointer-events: none;
    box-shadow: 0 12px 40px -20px rgba(0, 0, 0, 0.9);
  }
  #banner.on { opacity: 1; visibility: visible; transform: translate(-50%, 0); transition: opacity 0.3s ease, transform 0.3s ease; }

  /* ── 空视图 ── */
  #empty {
    position: fixed; left: 50%; top: 50%; transform: translate(-50%, -46%);
    padding: 22px 28px; text-align: center; opacity: 0; visibility: hidden;
    transition: opacity 0.4s ease, transform 0.4s cubic-bezier(0.16, 1, 0.3, 1), visibility 0s 0.4s;
    pointer-events: none;
  }
  #empty.on { opacity: 1; visibility: visible; transform: translate(-50%, -50%); pointer-events: auto; }
  #empty .empty-title { font-size: 14px; letter-spacing: 0.1em; color: #e2eaff; }
  #empty .empty-sub { font-size: 11.5px; color: rgba(160, 182, 232, 0.6); margin-top: 8px; letter-spacing: 0.04em; line-height: 1.9; }
  #importBtn {
    margin-top: 14px; appearance: none; border: 1px solid rgba(120, 160, 255, 0.34);
    background: rgba(84, 128, 255, 0.18); color: #dce7ff;
    font-family: var(--sans); font-size: 11.5px; letter-spacing: 0.06em;
    padding: 8px 18px; border-radius: 999px; cursor: pointer; transition: all 0.2s ease;
  }
  #importBtn[hidden] { display: none; }
  #importBtn:hover { background: rgba(84, 128, 255, 0.34); }
  #importBtn:disabled { opacity: 0.55; cursor: default; }

  /* ── 启动遮罩 ── */
  #boot {
    position: fixed; inset: 0; z-index: 9; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 18px; background: #04060f;
    transition: opacity 0.5s ease; letter-spacing: 0.14em;
  }
  #boot.gone { opacity: 0; visibility: hidden; pointer-events: none; transition: opacity 0.5s ease, visibility 0s 0.5s; }
  #boot.fail { background: #04060f; }
  #boot .boot-ring {
    width: 34px; height: 34px; border-radius: 50%;
    background: conic-gradient(from 0deg, rgba(120, 160, 255, 0), rgba(140, 180, 255, 0.9));
    mask: radial-gradient(circle, transparent 58%, #000 60%);
    -webkit-mask: radial-gradient(circle, transparent 58%, #000 60%);
    animation: spin 1.1s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  #boot .boot-txt { font-size: 11.5px; color: rgba(170, 190, 240, 0.72); text-align: center; line-height: 2; }
  #boot .boot-txt span { font-size: 10.5px; color: rgba(150, 172, 220, 0.4); }

  /* ── 纯净模式 ── */
  body.pure #brand, body.pure #views, body.pure #picker, body.pure #mood, body.pure #card,
  body.pure #legend, body.pure #tl, body.pure #hint, body.pure #banner {
    opacity: 0 !important; pointer-events: none !important;
  }
  #brand, #views, #picker, #mood, #legend, #tl, #hint { transition: opacity 0.4s ease; }

  @media (max-width: 920px) {
    #brand { left: 18px; top: 16px; max-width: 62vw; }
    #brand h1 { font-size: 21px; }
    #picker { top: 66px; gap: 8px; padding: 7px 10px; width: calc(100vw - 28px); max-width: none; }
    #picker label { flex: 1; }
    #picker select { max-width: none; width: 100%; min-width: 0; }
    #mood { right: 14px; top: 14px; padding: 8px 12px; }
    #compass { width: 42px; height: 42px; }
    #card { right: 14px; left: 14px; width: auto; top: auto; bottom: 88px; max-height: 46vh; overflow: auto; }
    #legend { display: none; }
    #tl { width: calc(100vw - 32px); bottom: 14px; }
    #hint { display: none; }
  }
`;

const HUD = `
<header id="brand">
  <div class="eyebrow">Memory Sea · 记忆星图</div>
  <h1>意识海</h1>
  <div class="stats" id="stats">—</div>
</header>

<nav id="views" class="glass" hidden>
  <button data-view="global">全局</button>
  <button data-view="workspace">工作区</button>
  <button data-view="session">会话</button>
</nav>

<div id="picker" class="glass" hidden>
  <label>工作区
    <select id="wsSelect" aria-label="选择工作区"></select>
  </label>
  <label>会话
    <select id="sessSelect" aria-label="选择会话" disabled></select>
  </label>
</div>

<section id="mood" class="glass">
  <canvas id="compass" width="52" height="52"></canvas>
  <div>
    <div class="mood-label" id="moodLabel">—</div>
    <div class="mood-sub" id="moodSub"></div>
  </div>
</section>

<aside id="card" class="glass">
  <button id="cardClose" class="x" aria-label="关闭">×</button>
  <div class="eyebrow" id="cardKicker">事件</div>
  <div class="card-text" id="cardText"></div>
  <div class="card-kv" id="cardKv"></div>
  <div class="card-curve" id="cardCurve"></div>
  <div class="card-path" id="cardPath"></div>
</aside>

<div id="legend">
  <div class="ramp"></div>
  <div class="ramp-words"><span>负 · 冷</span><span>平</span><span>正 · 暖</span></div>
  <div class="legend-note">亮 = 权重 · 晕大 = 记得糊 · 灰雾 = 从没被想起过</div>
</div>

<div id="tl" class="glass">
  <span class="tl-date" id="tlDate">现在</span>
  <input id="tlRange" type="range" min="0" max="1000" value="1000" aria-label="时间轴">
  <button id="tlNow">回到现在</button>
</div>

<div id="hint">
  <div>拖拽旋转 · 滚轮推进 · 右键平移 · 双击飞过去</div>
  <div>点星 = 唤起 · 再点一颗 = 最短路径 · <b>H</b> 纯净 · <b>S</b> 存图</div>
</div>

<div id="empty" class="glass">
  <div class="empty-title" id="emptyTitle">这个视图还没有事件</div>
  <div class="empty-sub" id="emptySub">换到「全局」看看全部记忆，或者先去记一件事</div>
  <button id="importBtn" hidden>导入到星图</button>
</div>
<div id="banner"></div>
<div id="fps" hidden></div>
`;

/**
 * @param {{
 *   title?: string,
 *   view?: string,
 *   data?: object|null,
 *   galaxySrc?: string,
 *   appSrc?: string,
 *   live?: { api: string, galaxyUrl: string },
 * }} [options]
 * @returns {string} 完整 HTML
 */
export function renderPage(options = {}) {
  const title = String(options.title ?? '记忆星图 · 意识海');
  const appSrc = options.appSrc ?? readLocal(APP_SRC_URL);
  const live = options.live ?? null;
  const galaxySrc = live ? '' : options.galaxySrc ?? readLocal(GALAXY_SRC_URL);

  const boot = live
    ? `{ live: ${embedJson(live)}, view: ${embedJson(options.view ?? 'global')}, context: ${embedJson(options.context ?? {})} }`
    : `{ data: ${embedJson(options.data ?? null)} }`;

  const galaxyTag = live
    ? `<script src="${escHtml(live.galaxyUrl)}"></script>`
    : `<script>${galaxySrc}</script>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>${escHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<canvas id="gl"></canvas>
<canvas id="fx"></canvas>
<div id="hud">${HUD}</div>
<div id="boot"><div class="boot-ring"></div><div class="boot-txt">意识海 · 生成中</div></div>
<noscript><div style="position:fixed;inset:0;display:grid;place-items:center">这份星图需要 JavaScript</div></noscript>
<script>window.__STARMAP_BOOT__ = ${boot};</script>
${galaxyTag}
<script>${appSrc}</script>
</body>
</html>`;
}

export const PAGE_HOOKS = [
  'selectPath',
  'renderTimeline',
  'weatherOf',
  'savePng',
  'drawClusterLabels',
  'fogOf',
  'drawCurve',
  'replayLastRecall',
];
