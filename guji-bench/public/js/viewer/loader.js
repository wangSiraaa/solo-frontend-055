// 修复版装载器：翻页防抖 + 小容量邻页缓存
// 三条铁律：
//   1. 每次换页立刻掐断在途拉取（AbortController），无效传输不滞留
//   2. 解码完成先验代（generation），晚到旧卷立即 close() 销毁，绝不落盘
//   3. 只有当前代的目标叶能触发呈像，零晚到旧图倒覆
export function createLoader({ vol, eds, tileN, cache, metrics, onTile, onSettled }) {
  let ctrl = null;
  let gen = 0;

  const keyOf = (ed, p, t) => `${vol.id}:${ed}:${p}:${t}`;
  const urlOf = (ed, p, t) => `/tile/${vol.id}/${ed}/${p}/${t}.png`;

  async function loadTile(ed, p, t, g, signal) {
    metrics.inFlight++;
    metrics.fetched++;
    try {
      const res = await fetch(urlOf(ed, p, t), { signal });
      if (g !== gen) { metrics.lateDrops++; return; } // 传输间被换代
      const blob = await res.blob();
      if (g !== gen) { metrics.lateDrops++; return; }
      const bmp = await createImageBitmap(blob);
      metrics.decoded++;
      if (g !== gen) { // 解码完已成旧卷：立刻销毁，不进缓存不上屏
        bmp.close();
        metrics.closed++;
        metrics.lateDrops++;
        return;
      }
      metrics.liveBitmaps++;
      cache.put(keyOf(ed, p, t), bmp); // 超容淘汰由缓存负责 close()
      onTile(p, g);
    } catch (e) {
      if (e && e.name === 'AbortError') metrics.aborted++;
      else metrics.errors++;
    } finally {
      metrics.inFlight--;
    }
  }

  async function loadSpread(p, g, signal) {
    const jobs = [];
    for (const ed of eds) {
      for (let t = 0; t < tileN; t++) {
        if (cache.has(keyOf(ed, p, t))) continue; // 邻页缓存命中，回翻不重下
        jobs.push(loadTile(ed, p, t, g, signal));
      }
    }
    await Promise.allSettled(jobs);
    if (g !== gen) return;
    onSettled(p, g);
    prefetch(p, g, signal); // 摊薄回翻：安静后预取邻页
  }

  function prefetch(p, g, signal) {
    for (const q of [p - 1, p + 1]) {
      if (q < 0 || q >= vol.pages) continue;
      for (const ed of eds) {
        for (let t = 0; t < tileN; t++) {
          if (cache.has(keyOf(ed, q, t))) continue;
          loadTile(ed, q, t, g, signal); // 同代同信号：一翻页即被掐
        }
      }
    }
  }

  return {
    // 每次换页立即调用：换代 + 掐断全部在途（含邻页预取）
    interrupt() {
      gen++;
      if (ctrl) {
        ctrl.abort();
        ctrl = null;
      }
    },
    // 防抖落定后调用：以当前代起装目标叶
    load(p) {
      if (!ctrl) ctrl = new AbortController();
      loadSpread(p, gen, ctrl.signal);
    },
    dispose() {
      gen++;
      if (ctrl) ctrl.abort();
      ctrl = null;
    },
    get gen() { return gen; },
  };
}
