// 双图引擎：宋版/明版并排，滚轮同步缩放，方向键连翻。
// 快翻调度取「防抖 + 小容量邻页缓存」一路，但淘汰与竞态全部收口：
//   换页即掐在途 → 解码验代 → 晚到即毁 → 唯目标叶上屏。
import { BitmapCache } from './cache.js';
import { createLoader } from './loader.js';
import { createLegacyLoader } from './loader-legacy.js';
import { mountSignoff } from './signoff.js';

const TILE_COLS = 3, TILE_ROWS = 4;
const TILE_N = TILE_COLS * TILE_ROWS;
const TILE_PX = 512;
const PAGE_W = TILE_COLS * TILE_PX;
const PAGE_H = TILE_ROWS * TILE_PX;
const EDS = ['song', 'ming'];
const CACHE_TILES = TILE_N * EDS.length * 3; // 目标叶 + 左右邻叶，合三叶
const DEBOUNCE_MS = 90;

export function mountViewer(root, vol, { onExit } = {}) {
  const legacy = new URLSearchParams(location.search).has('legacy');

  root.innerHTML = `
    <section class="viewer">
      <div class="bar">
        <button type="button" data-act="exit">‹ 卷目</button>
        <button type="button" data-act="prev">‹ 前叶</button>
        <span class="pg" data-ref="pg"></span>
        <button type="button" data-act="next">后叶 ›</button>
        <span class="zoom" data-ref="zm"></span>
        <button type="button" data-act="fit">复位</button>
      </div>
      <div class="panes">
        <figure><figcaption>宋版书影</figcaption><canvas data-ed="song"></canvas></figure>
        <figure><figcaption>明版书影</figcaption><canvas data-ed="ming"></canvas></figure>
      </div>
      <div class="signoff" data-ref="signoff"></div>
    </section>`;

  const $ = (sel) => root.querySelector(sel);
  const panes = { song: $('[data-ed="song"]'), ming: $('[data-ed="ming"]') };
  const pgEl = $('[data-ref="pg"]');
  const zmEl = $('[data-ref="zm"]');

  const state = { page: 0 };
  const view = { scale: 1 };
  const metrics = (window.__bench = {
    mode: legacy ? 'legacy' : 'fixed',
    fetched: 0, aborted: 0, decoded: 0, closed: 0, evicted: 0, errors: 0,
    lateDrops: 0, staleDraws: 0, renders: 0,
    inFlight: 0, liveBitmaps: 0,
    targetPage: 0, settledPage: -1, lastDrawnPage: -1, settleSeq: 0,
    paneScale: { song: 1, ming: 1 },
    cacheCap: CACHE_TILES,
  });

  // ---- 位图缓存：淘汰即销毁
  const cache = new BitmapCache(CACHE_TILES, {
    onEvict(key, bmp) {
      bmp.close();
      metrics.closed++;
      metrics.evicted++;
      metrics.liveBitmaps--;
    },
  });

  const keyOf = (ed, p, t) => `${vol.id}:${ed}:${p}:${t}`;

  // ---- 呈像：永远只画 state.page，结构上杜绝旧卷上屏
  function drawPane(ed) {
    const cv = panes[ed];
    const ctx = cv.getContext('2d');
    const fit = Math.min(cv.width / PAGE_W, cv.height / PAGE_H);
    const s = fit * view.scale;
    const ox = (cv.width - PAGE_W * s) / 2;
    const oy = (cv.height - PAGE_H * s) / 2;
    ctx.fillStyle = '#2b2b2b';
    ctx.fillRect(0, 0, cv.width, cv.height);
    for (let t = 0; t < TILE_N; t++) {
      const col = t % TILE_COLS, row = (t / TILE_COLS) | 0;
      const dx = ox + col * TILE_PX * s, dy = oy + row * TILE_PX * s;
      const dw = TILE_PX * s, dh = TILE_PX * s;
      const bmp = lookup(keyOf(ed, state.page, t));
      if (bmp) {
        ctx.drawImage(bmp, dx, dy, dw, dh);
      } else {
        ctx.fillStyle = '#d8d2c4';
        ctx.fillRect(dx, dy, dw, dh);
        ctx.strokeStyle = '#b9b2a2';
        ctx.strokeRect(dx, dy, dw, dh);
      }
    }
    metrics.paneScale[ed] = view.scale;
  }

  function render() {
    for (const ed of EDS) drawPane(ed);
    metrics.renders++;
    metrics.lastDrawnPage = state.page;
  }

  // 旧式直绘：晚到旧瓦不经验代直接盖屏（仅 legacy 对照组使用）
  function drawTileAt(ed, t, bmp) {
    const cv = panes[ed];
    const ctx = cv.getContext('2d');
    const fit = Math.min(cv.width / PAGE_W, cv.height / PAGE_H);
    const s = fit * view.scale;
    const ox = (cv.width - PAGE_W * s) / 2;
    const oy = (cv.height - PAGE_H * s) / 2;
    const col = t % TILE_COLS, row = (t / TILE_COLS) | 0;
    ctx.drawImage(bmp, ox + col * TILE_PX * s, oy + row * TILE_PX * s, TILE_PX * s, TILE_PX * s);
  }

  // ---- 装载器
  let lookup;
  let loader;
  if (legacy) {
    loader = createLegacyLoader({
      vol, eds: EDS, tileN: TILE_N, metrics,
      drawTile(page, ed, t, bmp) {
        if (page !== state.page) metrics.staleDraws++;
        drawTileAt(ed, t, bmp);
      },
    });
    lookup = (k) => loader.get(k);
  } else {
    loader = createLoader({
      vol, eds: EDS, tileN: TILE_N, cache, metrics,
      onTile(page) { if (page === state.page) render(); },
      onSettled(page) {
        metrics.settledPage = page;
        metrics.settleSeq++;
        if (page === state.page) render();
      },
    });
    lookup = (k) => cache.get(k);
  }

  // ---- 翻叶
  let timer = null;
  function requestPage(p) {
    const n = vol.pages;
    p = ((p % n) + n) % n; // 循环翻叶
    state.page = p;
    metrics.targetPage = p;
    updateBar();
    if (legacy) {
      // 旧式对照：每击都起装，不防抖、不掐断、不验代
      render();
      loader.load(p);
      signoff?.refresh();
      return;
    }
    // 修复版：换代掐断立刻做，起装防抖落定做
    loader.interrupt();
    clearTimeout(timer);
    timer = setTimeout(() => {
      render();       // 先清出目标叶：缓存命中即现，未命中留白待瓦
      loader.load(p);
      signoff?.refresh();
    }, DEBOUNCE_MS);
  }

  function updateBar() {
    pgEl.textContent = `第 ${state.page + 1} / ${vol.pages} 叶`;
    zmEl.textContent = `×${view.scale.toFixed(2)}`;
  }

  // ---- 双图联动滚轮缩放：两格共用同一 view.scale，倍率天然同步
  function onWheel(e) {
    e.preventDefault();
    const k = Math.exp(-e.deltaY * 0.0016);
    view.scale = Math.min(4, Math.max(0.5, view.scale * k));
    updateBar();
    render();
  }
  for (const ed of EDS) panes[ed].addEventListener('wheel', onWheel, { passive: false });

  function onKey(e) {
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') requestPage(state.page + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') requestPage(state.page - 1);
  }
  window.addEventListener('keydown', onKey);

  root.querySelector('[data-act="prev"]').addEventListener('click', () => requestPage(state.page - 1));
  root.querySelector('[data-act="next"]').addEventListener('click', () => requestPage(state.page + 1));
  root.querySelector('[data-act="fit"]').addEventListener('click', () => { view.scale = 1; updateBar(); render(); });
  root.querySelector('[data-act="exit"]').addEventListener('click', dispose);

  // ---- 画布尺寸
  function fitCanvas() {
    for (const ed of EDS) {
      const cv = panes[ed];
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.max(1, Math.round(cv.clientWidth * dpr));
      cv.height = Math.max(1, Math.round(cv.clientHeight * dpr));
    }
    render();
  }
  const onResize = () => fitCanvas();
  window.addEventListener('resize', onResize);

  // ---- 签收台：读当前卷页叶次
  const signoff = mountSignoff($('[data-ref="signoff"]'), {
    vol,
    getLeaf: () => state.page + 1,
  });

  function dispose() {
    clearTimeout(timer);
    loader.dispose();
    cache.clear();
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    onExit?.();
  }

  fitCanvas();
  updateBar();
  requestPage(0);

  return { dispose, requestPage };
}
